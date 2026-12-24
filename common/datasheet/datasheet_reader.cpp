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

#include <datasheet/datasheet_reader.h>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include <set>

namespace DATASHEET
{

const char* FamilyName( FAMILY aFamily )
{
    switch( aFamily )
    {
    case FAMILY::GULL2: return "gull2";
    case FAMILY::GULL4: return "gull4";
    case FAMILY::NOLEAD2: return "nolead2";
    case FAMILY::NOLEAD4: return "nolead4";
    case FAMILY::SOT: return "sot";
    case FAMILY::BGA: return "bga";
    case FAMILY::DIP: return "dip";
    case FAMILY::CHIP: return "chip";
    default: return "";
    }
}


FAMILY FamilyFromName( const std::string& aName )
{
    for( FAMILY f : { FAMILY::GULL2, FAMILY::GULL4, FAMILY::NOLEAD2, FAMILY::NOLEAD4, FAMILY::SOT, FAMILY::BGA,
                      FAMILY::DIP, FAMILY::CHIP } )
        if( aName == FamilyName( f ) )
            return f;

    return FAMILY::NONE;
}

namespace
{

std::string upper( std::string s )
{
    for( char& c : s )
        c = (char) toupper( (unsigned char) c );

    return s;
}


std::string lower( std::string s )
{
    for( char& c : s )
        c = (char) tolower( (unsigned char) c );

    return s;
}


std::string trim( const std::string& s )
{
    size_t a = 0, b = s.size();

    while( a < b && isspace( (unsigned char) s[a] ) )
        a++;

    while( b > a && isspace( (unsigned char) s[b - 1] ) )
        b--;

    return s.substr( a, b - a );
}


bool allDigits( const std::string& s )
{
    if( s.empty() )
        return false;

    for( char c : s )
        if( !isdigit( (unsigned char) c ) )
            return false;

    return true;
}


/// A number as datasheets write it: "1.27", "0,50" (European comma), ".5".  NAN when it is not one.
double number( const std::string& aText )
{
    std::string s = trim( aText );

    if( s.empty() )
        return NAN;

    std::string t;

    for( char c : s )
        t += c == ',' ? '.' : c;

    // a unicode minus
    if( t.compare( 0, 3, "\xE2\x88\x92" ) == 0 )
        t = "-" + t.substr( 3 );

    char*  end = nullptr;
    double v = strtod( t.c_str(), &end );

    if( end == t.c_str() || *end != '\0' )
        return NAN;

    return v;
}


bool isDash( const std::string& s )
{
    return s == "-" || s == "\xE2\x80\x93" || s == "\xE2\x80\x94" || s == "\xE2\x80\x90" || s == "--" || s == "/"
           || s == "\xE2\x88\x92" || s == "x" || s == "\xC2\xB7";
}

// ------------------------------------------------------------------------------------------------ lines and cells

struct CELL
{
    double      x0, x1, y, size;
    std::string text;
    std::vector<std::string> words;
};

struct LINE
{
    double            y = 0, size = 0;
    std::vector<CELL> cells;
    std::vector<const PDF_WORD*> words;

    std::string text() const
    {
        std::string out;

        for( const CELL& c : cells )
            out += ( out.empty() ? "" : "  " ) + c.text;

        return out;
    }
};

/// A run of vertical words in one column (a rotated table heading).
struct VPHRASE
{
    double      x0, x1, top, bottom;
    std::string text;
};

struct PAGE_LAYOUT
{
    std::vector<LINE>    lines;
    std::vector<VPHRASE> vertical;
};


PAGE_LAYOUT layout( const PDF_PAGE& aPage, double aCellGap = 0.6 )
{
    PAGE_LAYOUT                  out;
    std::vector<const PDF_WORD*> horiz, vert;

    for( const PDF_WORD& w : aPage.words )
        ( w.dir == 0 ? horiz : vert ).push_back( &w );

    std::stable_sort( horiz.begin(), horiz.end(),
                      []( const PDF_WORD* a, const PDF_WORD* b ) { return a->y < b->y; } );

    for( const PDF_WORD* w : horiz )
    {
        LINE* line = nullptr;

        // the lines near the end only: they are in order of y
        for( int i = (int) out.lines.size() - 1; i >= 0 && i >= (int) out.lines.size() - 4; i-- )
        {
            LINE& l = out.lines[i];

            if( std::fabs( l.y - w->y ) < 0.4 * std::min( l.size, w->size ) )
            {
                line = &l;
                break;
            }
        }

        if( !line )
        {
            out.lines.emplace_back();
            line = &out.lines.back();
            line->y = w->y;
            line->size = w->size;
        }

        line->words.push_back( w );
        line->size = std::max( line->size, w->size );
    }

    for( LINE& l : out.lines )
    {
        std::stable_sort( l.words.begin(), l.words.end(),
                          []( const PDF_WORD* a, const PDF_WORD* b ) { return a->x0 < b->x0; } );

        for( const PDF_WORD* w : l.words )
        {
            if( !l.cells.empty() && w->x0 - l.cells.back().x1 < aCellGap * std::max( w->size, l.cells.back().size )
                && w->x0 - l.cells.back().x1 > -w->size )
            {
                CELL& c = l.cells.back();
                c.text += " " + w->text;
                c.words.push_back( w->text );
                c.x1 = std::max( c.x1, w->x1 );
                c.size = std::max( c.size, w->size );
            }
            else
            {
                l.cells.push_back( { w->x0, w->x1, w->y, w->size, w->text, { w->text } } );
            }
        }
    }

    // vertical words into phrases: one column, following each other
    std::stable_sort( vert.begin(), vert.end(),
                      []( const PDF_WORD* a, const PDF_WORD* b )
                      {
                          if( std::fabs( a->x0 - b->x0 ) > 1.5 )
                              return a->x0 < b->x0;

                          return a->dir == 1 ? a->bottom > b->bottom : a->top < b->top;
                      } );

    for( const PDF_WORD* w : vert )
    {
        if( !out.vertical.empty() )
        {
            VPHRASE& v = out.vertical.back();
            bool     closeEnough = std::fabs( v.x0 - w->x0 ) < 1.5
                        && ( w->dir == 1 ? v.top - w->bottom < w->size * 0.8 : w->top - v.bottom < w->size * 0.8 );

            if( closeEnough )
            {
                v.text += " " + w->text;
                v.top = std::min( v.top, w->top );
                v.bottom = std::max( v.bottom, w->bottom );
                v.x1 = std::max( v.x1, w->x1 );
                continue;
            }
        }

        out.vertical.push_back( { w->x0, w->x1, w->top, w->bottom, w->text } );
    }

    return out;
}

// ------------------------------------------------------------------------------------------------ packages

struct FAMILY_WORD
{
    const char* word;
    FAMILY      family;
    int         pins;   // a name that fixes the count (SOT-666), else 0
};

const std::vector<FAMILY_WORD>& familyWords()
{
    static const std::vector<FAMILY_WORD> words = {
        // longest first within a prefix
        { "HTSSOP", FAMILY::GULL2, 0 },  { "TSSOP", FAMILY::GULL2, 0 },   { "ETSSOP", FAMILY::GULL2, 0 },
        { "VSSOP", FAMILY::GULL2, 0 },   { "SSOP", FAMILY::GULL2, 0 },    { "QSOP", FAMILY::GULL2, 0 },
        { "MSOP", FAMILY::GULL2, 0 },    { "HSOP", FAMILY::GULL2, 0 },    { "TSOP", FAMILY::GULL2, 0 },
        { "SOIC", FAMILY::GULL2, 0 },    { "SOP", FAMILY::GULL2, 0 },     { "SO", FAMILY::GULL2, 0 },
        { "HTQFP", FAMILY::GULL4, 0 },   { "LQFP", FAMILY::GULL4, 0 },    { "TQFP", FAMILY::GULL4, 0 },
        { "PQFP", FAMILY::GULL4, 0 },    { "MQFP", FAMILY::GULL4, 0 },    { "QFP", FAMILY::GULL4, 0 },
        { "UFQFPN", FAMILY::NOLEAD4, 0 }, { "VFQFPN", FAMILY::NOLEAD4, 0 }, { "DHVQFN", FAMILY::NOLEAD4, 0 },
        { "HVQFN", FAMILY::NOLEAD4, 0 }, { "VQFN", FAMILY::NOLEAD4, 0 },  { "WQFN", FAMILY::NOLEAD4, 0 },
        { "UQFN", FAMILY::NOLEAD4, 0 },  { "XQFN", FAMILY::NOLEAD4, 0 },  { "TQFN", FAMILY::NOLEAD4, 0 },
        { "UFQFN", FAMILY::NOLEAD4, 0 }, { "QFN", FAMILY::NOLEAD4, 0 },   { "LFCSP", FAMILY::NOLEAD4, 0 },
        { "MLF", FAMILY::NOLEAD4, 0 },   { "MLP", FAMILY::NOLEAD4, 0 },   { "LGA", FAMILY::NOLEAD4, 0 },
        { "X2SON", FAMILY::NOLEAD2, 0 }, { "WSON", FAMILY::NOLEAD2, 0 },  { "VSON", FAMILY::NOLEAD2, 0 },
        { "USON", FAMILY::NOLEAD2, 0 },  { "SON", FAMILY::NOLEAD2, 0 },   { "UDFN", FAMILY::NOLEAD2, 0 },
        { "WDFN", FAMILY::NOLEAD2, 0 },  { "TDFN", FAMILY::NOLEAD2, 0 },  { "XDFN", FAMILY::NOLEAD2, 0 },
        { "DFN", FAMILY::NOLEAD2, 0 },
        { "TSOT23", FAMILY::SOT, 0 },    { "SOT23", FAMILY::SOT, 0 },     { "SOT363", FAMILY::SOT, 6 },
        { "SOT353", FAMILY::SOT, 5 },    { "SOT323", FAMILY::SOT, 3 },    { "SOT666", FAMILY::SOT, 6 },
        { "SOT563", FAMILY::SOT, 6 },    { "SC70", FAMILY::SOT, 0 },      { "SC88", FAMILY::SOT, 6 },
        { "TFBGA", FAMILY::BGA, 0 },     { "UFBGA", FAMILY::BGA, 0 },     { "LFBGA", FAMILY::BGA, 0 },
        { "VFBGA", FAMILY::BGA, 0 },     { "CABGA", FAMILY::BGA, 0 },     { "CSBGA", FAMILY::BGA, 0 },
        { "FBGA", FAMILY::BGA, 0 },      { "DSBGA", FAMILY::BGA, 0 },     { "BGA", FAMILY::BGA, 0 },
        { "WLCSP", FAMILY::BGA, 0 },     { "UCSP", FAMILY::BGA, 0 },      { "CSP", FAMILY::BGA, 0 },
        { "PDIP", FAMILY::DIP, 0 },      { "DIP", FAMILY::DIP, 0 },
    };
    // the longest word that starts a name is its family ("SOT23" before "SO")
    static const std::vector<FAMILY_WORD> sorted = []()
    {
        std::vector<FAMILY_WORD> w = words;
        std::stable_sort( w.begin(), w.end(),
                          []( const FAMILY_WORD& a, const FAMILY_WORD& b ) { return strlen( a.word ) > strlen( b.word ); } );
        return w;
    }();

    return sorted;
}


/// The words of a line for package names: split at spaces and brackets, kept whole across '-'.
std::vector<std::string> tokens( const std::string& aText )
{
    std::vector<std::string> out;
    std::string              cur;

    for( char c : aText )
    {
        if( isspace( (unsigned char) c ) || c == ',' || c == ';' || c == ':' || c == '(' || c == ')' || c == '['
            || c == ']' || c == '"' )
        {
            if( !cur.empty() )
                out.push_back( cur );

            cur.clear();

            if( c == '(' || c == ')' || c == ',' )
                out.push_back( std::string( 1, c ) );
        }
        else
        {
            cur += c;
        }
    }

    if( !cur.empty() )
        out.push_back( cur );

    return out;
}


std::string noDash( const std::string& s )
{
    std::string out;

    for( char c : s )
        if( c != '-' && c != '_' && c != ' ' )
            out += c;

    return out;
}


/// "48-pin" / "48-lead" / "48-ball": the count, else 0.
int countWord( const std::string& aToken )
{
    std::string t = lower( aToken );
    size_t      d = 0;

    while( d < t.size() && isdigit( (unsigned char) t[d] ) )
        d++;

    if( d == 0 || d > 4 )
        return 0;

    std::string rest = t.substr( d );

    if( !rest.empty() && rest[0] == '-' )
        rest = rest.substr( 1 );

    if( rest == "pin" || rest == "pins" || rest == "lead" || rest == "leads" || rest == "ball" || rest == "balls"
        || rest == "terminal" || rest == "bump" || rest == "bumps" || rest == "pad" )
        return atoi( t.substr( 0, d ).c_str() );

    return 0;
}

struct MENTION
{
    std::string name, key, word;
    FAMILY      family;
    int         pins;
};


/// The package names in a line of text.
std::vector<MENTION> findPackages( const std::string& aText )
{
    std::vector<MENTION>     out;
    std::vector<std::string> tk = tokens( aText );

    for( size_t i = 0; i < tk.size(); i++ )
    {
        std::string t = upper( tk[i] );

        // footnote marks and trailing dots
        while( !t.empty() && ( t.back() == '.' || t.back() == '*' ) )
            t.pop_back();

        std::string n = noDash( t );

        for( const FAMILY_WORD& fw : familyWords() )
        {
            size_t len = strlen( fw.word );

            if( n.compare( 0, len, fw.word ) != 0 )
                continue;

            std::string rest = n.substr( len );
            int         pins = fw.pins;

            if( !rest.empty() )
            {
                size_t d = 0;

                while( d < rest.size() && isdigit( (unsigned char) rest[d] ) )
                    d++;

                if( d == 0 )
                {
                    // "QFNs", "SOICW": a different word unless the rest is a known suffix
                    if( rest != "S" && rest != "W" && rest != "N" )
                        break;

                    rest.clear();
                }
                else
                {
                    std::string suffix = rest.substr( d );

                    if( !( suffix.empty() || suffix == "L" || suffix == "EP" || suffix == "W" || suffix == "N"
                           || suffix == "DS" || suffix == "LD" ) )
                    {
                        // "SOT23-6L": the family's own digits are in its word; anything else is not a package
                        if( !pins )
                            break;
                    }

                    if( !pins )
                        pins = atoi( rest.substr( 0, d ).c_str() );
                }
            }

            if( !pins )
            {
                // "48-pin LQFP", "LQFP 48", TI's "D (SOIC, 8)"
                if( i > 0 )
                    pins = countWord( tk[i - 1] );

                if( !pins && i > 1 && allDigits( tk[i - 2] ) && lower( tk[i - 1] ).rfind( "pin", 0 ) == 0 )
                    pins = atoi( tk[i - 2].c_str() );

                if( !pins && i + 2 < tk.size() && tk[i + 1] == "," && allDigits( tk[i + 2] ) )
                    pins = atoi( tk[i + 2].c_str() );

                if( !pins && i + 1 < tk.size() && fw.family != FAMILY::SOT )
                {
                    // "VQFN 56L", "QFN 32", "LQFP 48-pin"
                    std::string nx = upper( tk[i + 1] );
                    size_t      d = 0;

                    while( d < nx.size() && isdigit( (unsigned char) nx[d] ) )
                        d++;

                    std::string suffix = nx.substr( d );

                    if( d > 0 && d <= 3
                        && ( suffix.empty() || suffix == "L" || suffix == "LD" || suffix == "-L" || suffix == "-PIN"
                             || suffix == "PIN" || suffix == "-LEAD" ) )
                    {
                        int v = atoi( nx.substr( 0, d ).c_str() );

                        if( v >= 3 && v <= 400 )
                            pins = v;
                    }
                }

                if( !pins && i + 1 < tk.size() && countWord( tk[i + 1] ) )
                    pins = countWord( tk[i + 1] );

                // "LGA overmold package, 14 pins": a count later in the line
                for( size_t j = i + 1; !pins && j + 1 < tk.size() && j < i + 8; j++ )
                {
                    std::string nx = lower( tk[j + 1] );

                    if( allDigits( tk[j] ) && ( nx == "pins" || nx == "leads" || nx == "balls" || nx == "pads" ) )
                        pins = atoi( tk[j].c_str() );
                }
            }

            if( fw.family == FAMILY::SOT && !pins && std::string( fw.word ) == "SOT23" )
                pins = 3;

            if( std::string( fw.word ) == "SO" && rest.empty() )
                break;   // "SO" alone is a word

            if( pins < 2 || pins > 2500 )
                break;

            MENTION m;
            m.word = fw.word;
            m.family = fw.family;
            m.pins = pins;
            m.key = std::string( fw.word ) + std::to_string( pins );
            // the name as written, with the count when the text gave it apart
            std::string written = tk[i];

            while( !written.empty() && ( written.back() == '.' || written.back() == '*' ) )
                written.pop_back();

            bool hasDigits = std::any_of( written.begin() + std::min( written.size(), len ), written.end(),
                                          []( char c ) { return isdigit( (unsigned char) c ); } );
            m.name = hasDigits ? written : written + "-" + std::to_string( pins );
            out.push_back( m );
            break;
        }
    }

    return out;
}


bool isPitch( double v )
{
    static const double pitches[] = { 0.3, 0.35, 0.4, 0.5, 0.635, 0.65, 0.8, 0.95, 1.0, 1.27, 1.9, 2.54 };

    for( double p : pitches )
        if( std::fabs( v - p ) < 0.006 )
            return true;

    return false;
}


/// "7 x 7 mm", "4*4mm", "4.4*5.0mm", "5x5x0.9": the first two numbers, mm.
bool findBody( const std::string& aText, double& aX, double& aY )
{
    std::string t = lower( aText );

    for( size_t i = 0; i < t.size(); i++ )
    {
        if( !isdigit( (unsigned char) t[i] ) || ( i > 0 && ( isalnum( (unsigned char) t[i - 1] ) || t[i - 1] == '.' ) ) )
            continue;

        char*  e1 = nullptr;
        double a = strtod( t.c_str() + i, &e1 );
        size_t j = e1 - t.c_str();

        while( j < t.size() && t[j] == ' ' )
            j++;

        bool mmA = false;

        if( t.compare( j, 2, "mm" ) == 0 )
        {
            mmA = true;
            j += 2;

            while( j < t.size() && t[j] == ' ' )
                j++;
        }

        bool sep = false;

        if( j < t.size() && ( t[j] == 'x' || t[j] == '*' ) )
        {
            j++;
            sep = true;
        }
        else if( t.compare( j, 2, "\xC3\x97" ) == 0 )   // ×
        {
            j += 2;
            sep = true;
        }

        if( !sep )
            continue;

        while( j < t.size() && t[j] == ' ' )
            j++;

        if( j >= t.size() || !isdigit( (unsigned char) t[j] ) )
            continue;

        char*  e2 = nullptr;
        double b = strtod( t.c_str() + j, &e2 );
        size_t k = e2 - t.c_str();

        while( k < t.size() && t[k] == ' ' )
            k++;

        bool mm = mmA || t.compare( k, 2, "mm" ) == 0 || t.compare( k, 1, "x" ) == 0 || t.compare( k, 1, "*" ) == 0
                  || k >= t.size() || t[k] == ')' || t[k] == ',';

        if( mm && a >= 0.4 && a <= 80 && b >= 0.4 && b <= 80 )
        {
            aX = a;
            aY = b;
            return true;
        }
    }

    return false;
}


/// A pitch written beside a package: "0.4mm", "0.5 mm pitch", "pitch 0.65".
double findPitch( const std::string& aText, double aBodyX, double aBodyY )
{
    std::string t = lower( aText );

    for( size_t i = 0; i < t.size(); i++ )
    {
        if( !( isdigit( (unsigned char) t[i] ) || ( t[i] == '.' && i + 1 < t.size() && isdigit( (unsigned char) t[i + 1] ) ) )
            || ( i > 0 && ( isalnum( (unsigned char) t[i - 1] ) || t[i - 1] == '.' || t[i - 1] == '*' || t[i - 1] == 'x' ) ) )
            continue;

        char*  e = nullptr;
        double v = strtod( t.c_str() + i, &e );
        size_t j = e - t.c_str();

        while( j < t.size() && t[j] == ' ' )
            j++;

        bool unit = t.compare( j, 2, "mm" ) == 0;
        bool pitchWord = t.find( "pitch" ) != std::string::npos;

        if( ( unit || pitchWord ) && isPitch( v ) && v != aBodyX && v != aBodyY
            && !( j < t.size() && ( t[j] == 'x' || t[j] == '*' ) ) )
            return v;

        i = j;
    }

    return 0;
}

// ------------------------------------------------------------------------------------------------ dimension tables

bool jedecSymbol( const std::string& aText, std::string& aOut )
{
    static const std::set<std::string> symbols = {
        "A", "A1", "A2", "A3", "b", "b1", "b2", "b3", "c", "c1", "D", "D1", "D2", "D3", "E", "E1", "E2", "E3", "e",
        "e1", "eB", "eA", "H", "HD", "HE", "L", "L1", "L2", "L3", "Lp", "K", "k", "N", "ND", "NE", "R", "R1", "M",
        "aaa", "bbb", "ccc", "ddd", "eee", "fff", "Q", "Z", "ZD", "ZE", "SD", "SE", "y", "F", "G", "B", "B1", "C",
        "Øb", "Φb", "φb"
    };
    std::string t = trim( aText );

    // "A (1)", "e(2)": a footnote mark
    size_t paren = t.find( '(' );

    if( paren != std::string::npos && paren > 0 )
        t = trim( t.substr( 0, paren ) );

    if( symbols.count( t ) )
    {
        aOut = t;

        if( aOut == "Øb" || aOut == "Φb" || aOut == "φb" )
            aOut = "b";

        if( aOut == "Lp" )
            aOut = "L";

        return true;
    }

    return false;
}

struct DIM_HEADER
{
    std::vector<std::pair<double, int>> cols;   // x centre -> 0 min, 1 nom, 2 max
    double                              inchX = -1, mmX = -1;
};

struct DIM_BLOCK
{
    std::map<std::string, DIM> dims;
    double                     top = 0, bottom = 0;
    int                        rows = 0;
};


/// Reads the dimension tables on a page (rows that start with a JEDEC letter followed by numbers).
std::vector<DIM_BLOCK> dimBlocks( const PAGE_LAYOUT& aPage )
{
    std::vector<DIM_BLOCK> out;
    DIM_HEADER             header;
    double                 headerY = -1e9;
    DIM_BLOCK              cur;
    double                 lastY = -1e9;

    auto flush = [&]()
    {
        if( cur.rows >= 4 && ( cur.dims.count( "D" ) || cur.dims.count( "E" ) || cur.dims.count( "e" ) ) )
            out.push_back( cur );

        cur = DIM_BLOCK();
    };

    for( const LINE& line : aPage.lines )
    {
        // a header line: Min / Nom / Typ / Max, and the units
        int  marks = 0;
        DIM_HEADER h;

        for( const CELL& c : line.cells )
        {
            for( size_t wi = 0; wi < c.words.size(); wi++ )
            {
                std::string w = lower( c.words[wi] );

                while( !w.empty() && ( w.back() == '.' || w.back() == ':' ) )
                    w.pop_back();

                // a word's own centre: estimate from the cell when the cell holds several
                double cx = ( c.x0 + c.x1 ) / 2;

                if( c.words.size() > 1 )
                {
                    double step = ( c.x1 - c.x0 ) / c.words.size();
                    cx = c.x0 + step * ( wi + 0.5 );
                }

                if( w == "min" || w == "minimum" )
                {
                    h.cols.push_back( { cx, 0 } );
                    marks++;
                }
                else if( w == "nom" || w == "typ" || w == "nominal" || w == "typical" )
                {
                    h.cols.push_back( { cx, 1 } );
                    marks++;
                }
                else if( w == "max" || w == "maximum" )
                {
                    h.cols.push_back( { cx, 2 } );
                    marks++;
                }
                else if( w.rfind( "inch", 0 ) == 0 )
                    h.inchX = cx;
                else if( w.rfind( "millimet", 0 ) == 0 || w == "mm" )
                    h.mmX = cx;
            }
        }

        if( marks >= 2 )
        {
            if( line.y - headerY > 60 || header.cols.empty() )
            {
                h.inchX = h.inchX >= 0 ? h.inchX : header.inchX;
                h.mmX = h.mmX >= 0 ? h.mmX : header.mmX;
            }

            header.cols = h.cols;

            if( h.inchX >= 0 )
                header.inchX = h.inchX;

            if( h.mmX >= 0 )
                header.mmX = h.mmX;

            headerY = line.y;
            continue;
        }

        if( h.inchX >= 0 || h.mmX >= 0 )
        {
            // a units line above the Min/Max line
            if( line.y - headerY > 80 )
                header = DIM_HEADER();

            if( h.inchX >= 0 )
                header.inchX = h.inchX;

            if( h.mmX >= 0 )
                header.mmX = h.mmX;

            headerY = std::max( headerY, line.y - 40 );
        }

        if( line.cells.size() < 2 )
            continue;

        std::string sym;

        if( !jedecSymbol( line.cells[0].text, sym ) )
            continue;

        // the values: numbers by position under the header, else in order
        struct V
        {
            double x, v;
            bool   inch;
        };

        std::vector<V> vals;
        bool           basic = false;
        bool           bad = false;

        for( size_t i = 1; i < line.cells.size(); i++ )
        {
            const CELL& c = line.cells[i];

            for( size_t wi = 0; wi < c.words.size(); wi++ )
            {
                std::string w = c.words[wi];
                std::string lw = lower( w );

                if( lw == "bsc" || lw == "basic" || lw == "ref" || lw == "typ" || lw == "typ." || lw == "nom" )
                {
                    basic = true;
                    continue;
                }

                if( isDash( w ) || w == "\xE2\x80\x94" || w.empty() )
                    continue;

                // "0.50BSC"
                size_t cut = lw.find( "bsc" );

                if( cut != std::string::npos && cut > 0 )
                {
                    w = w.substr( 0, cut );
                    basic = true;
                }

                double v = number( w );

                if( std::isnan( v ) )
                {
                    // degrees, words: not a length row
                    if( w.find( "\xC2\xB0" ) != std::string::npos )
                        bad = true;

                    continue;
                }

                double cx = ( c.x0 + c.x1 ) / 2;

                if( c.words.size() > 1 )
                {
                    double step = ( c.x1 - c.x0 ) / c.words.size();
                    cx = c.x0 + step * ( wi + 0.5 );
                }

                vals.push_back( { cx, v, false } );
            }
        }

        if( bad || vals.empty() )
            continue;

        if( line.y - lastY > 40 )
            flush();

        // which group of columns is millimetres
        bool   twoGroups = header.inchX >= 0 && header.mmX >= 0;
        double splitX = twoGroups ? ( header.inchX + header.mmX ) / 2 : 0;
        bool   inchFirst = twoGroups && header.inchX < header.mmX;
        bool   onlyInch = header.inchX >= 0 && header.mmX < 0;
        DIM    d;
        std::vector<V> mm;

        for( const V& v : vals )
        {
            bool inch = twoGroups ? ( inchFirst ? v.x < splitX : v.x > splitX ) : onlyInch;

            if( twoGroups && inch )
                continue;

            mm.push_back( { v.x, inch ? v.v * 25.4 : v.v, inch } );
        }

        if( !twoGroups && !header.cols.empty() && mm.size() > 3 )
        {
            // no units heading but two groups of three: the first is taken as mm unless the second is bigger
            std::vector<V> first( mm.begin(), mm.begin() + mm.size() / 2 );
            std::vector<V> second( mm.begin() + mm.size() / 2, mm.end() );
            mm = first[0].v >= second[0].v ? first : second;
        }

        if( !header.cols.empty() )
        {
            // nearest header column; with two unit groups use the group's own columns
            for( const V& v : mm )
            {
                double best = 1e9;
                int    which = -1;

                for( const auto& [x, k] : header.cols )
                {
                    if( twoGroups && ( inchFirst ? x < splitX : x > splitX ) )
                        continue;

                    if( std::fabs( x - v.x ) < best )
                    {
                        best = std::fabs( x - v.x );
                        which = k;
                    }
                }

                if( which == 0 && std::isnan( d.min ) )
                    d.min = v.v;
                else if( which == 1 && std::isnan( d.nom ) )
                    d.nom = v.v;
                else if( which == 2 && std::isnan( d.max ) )
                    d.max = v.v;
            }
        }
        else
        {
            if( mm.size() >= 3 )
            {
                d.min = mm[0].v;
                d.nom = mm[1].v;
                d.max = mm[2].v;
            }
            else if( mm.size() == 2 )
            {
                d.min = mm[0].v;
                d.max = mm[1].v;
            }
            else
            {
                d.nom = mm[0].v;
            }
        }

        if( basic && std::isnan( d.nom ) && std::isnan( d.min ) && std::isnan( d.max ) )
            continue;

        if( basic && !std::isnan( d.min ) && std::isnan( d.nom ) && std::isnan( d.max ) )
            std::swap( d.min, d.nom );

        if( !d.has() || d.hi() > 100 )
            continue;

        if( !cur.dims.count( sym ) )
            cur.dims[sym] = d;

        if( cur.rows == 0 )
            cur.top = line.y;

        cur.bottom = line.y;
        cur.rows++;
        lastY = line.y;
    }

    flush();
    return out;
}

// ------------------------------------------------------------------------------------------------ pin tables

/// A pin number as tables write it: "12", "A1", "AB12"; lists and ranges are split by pinNumbers().
bool pinNumberToken( const std::string& aText, bool& aBga )
{
    std::string t = trim( aText );
    aBga = false;

    // "4." in a numbered list
    if( t.size() > 1 && t.back() == '.' && allDigits( t.substr( 0, t.size() - 1 ) ) )
        t.pop_back();

    if( allDigits( t ) )
        return t.size() <= 4;

    // BGA balls: a row (A..Y, AA..) and a column
    size_t l = 0;

    while( l < t.size() && isupper( (unsigned char) t[l] ) )
        l++;

    if( l >= 1 && l <= 2 && l < t.size() && allDigits( t.substr( l ) ) && t.size() - l <= 2 )
    {
        static const std::string skip = "IOQSXZ";

        if( l == 1 && skip.find( t[0] ) == std::string::npos )
        {
            aBga = true;
            return true;
        }

        if( l == 2 && ( t[0] == 'A' || t[0] == 'B' ) && skip.find( t[1] ) == std::string::npos )
        {
            aBga = true;
            return true;
        }
    }

    std::string u = upper( t );
    return u == "EP" || u == "PAD" || u == "EPAD" || u == "TP" || u == "TAB" || u == "THERMAL PAD"
           || u == "EXPOSED PAD" || u == "PowerPAD" || u == "POWERPAD";
}


/// The pin numbers of a cell: "4, 9, 16", "1-3", "1~3", "A1/B2".
std::vector<std::string> pinNumbers( const std::string& aText )
{
    std::vector<std::string> out;
    std::string              t = trim( aText );
    std::string              norm;

    for( size_t i = 0; i < t.size(); i++ )
    {
        if( t.compare( i, 3, "\xE2\x80\x93" ) == 0 || t.compare( i, 3, "\xE2\x80\x94" ) == 0 )
        {
            norm += '-';
            i += 2;
        }
        else if( t[i] == '~' )
            norm += '-';
        else
            norm += t[i];
    }

    std::string cur;
    std::vector<std::string> parts;

    for( char c : norm )
    {
        if( c == ',' || c == ' ' || c == '/' || c == ';' )
        {
            if( !cur.empty() )
                parts.push_back( cur );

            cur.clear();
        }
        else
        {
            cur += c;
        }
    }

    if( !cur.empty() )
        parts.push_back( cur );

    for( size_t i = 0; i < parts.size(); i++ )
    {
        std::string p = parts[i];

        if( p.size() > 1 && p.back() == '.' )
            p.pop_back();
        size_t      dash = p.find( '-', 1 );

        if( dash != std::string::npos && allDigits( p.substr( 0, dash ) ) && allDigits( p.substr( dash + 1 ) ) )
        {
            int a = atoi( p.substr( 0, dash ).c_str() ), b = atoi( p.substr( dash + 1 ).c_str() );

            if( b > a && b - a < 64 )
                for( int k = a; k <= b; k++ )
                    out.push_back( std::to_string( k ) );

            continue;
        }

        bool bga;

        if( pinNumberToken( p, bga ) )
            out.push_back( upper( p ) == "PAD" || upper( p ) == "EPAD" || upper( p ) == "TP" ? "EP" : p );
        else if( p == "and" || p == "&" )
            continue;
        else
            return {};
    }

    return out;
}


bool numberCell( const std::string& aText )
{
    return isDash( trim( aText ) ) || !pinNumbers( aText ).empty();
}


/// A pin name: starts with a letter (or ~ / for an active-low mark), no spaces in the core, mostly capitals.
bool nameCell( const std::string& aText )
{
    std::string t = trim( aText );

    if( t.empty() || t.size() > 40 )
        return false;

    static const std::set<std::string> notNames = { "RW", "RO", "WO", "R/W", "RWA", "RW0", "RW1", "RWC", "W1C", "R",
                                                     "W", "RC", "WC", "RS", "PIN", "PINS", "NO", "NO.", "TABLE",
                                                     "FIGURE", "NOTE", "NOTES", "REV", "PAGE", "FIG", "FIG.", "BIT",
                                                     "BITS", "RESERVED", "TYP", "MIN", "MAX", "UNIT", "UNITS", "SYMBOL",
                                                     "PARAMETER", "NAME", "TYPE", "DESCRIPTION", "FUNCTION", "KV", "MV", "V",
                                                     "MA", "UA", "NA", "PF", "NF", "UF", "MHZ", "KHZ", "GHZ", "HZ", "NS",
                                                     "US", "MS", "MM", "DB", "DBM", "MW", "W", "KB", "MB", "GB", "OHM" };

    if( notNames.count( upper( t ) ) )
        return false;

    unsigned char c0 = t[0];

    if( !( isalpha( c0 ) || c0 == '~' || c0 == '/' || c0 == '!' || c0 == '#' || c0 == '_' ) )
        return false;

    int upperCount = 0, letters = 0, spaces = 0;

    for( unsigned char c : t )
    {
        if( isalpha( c ) )
        {
            letters++;

            if( isupper( c ) )
                upperCount++;
        }

        if( c == ' ' )
            spaces++;
    }

    if( letters == 0 || spaces > 2 )
        return false;

    // a pin name has capitals; ordinary words ("Supply", "The") do not
    return upperCount * 2 >= letters;
}


bool typeCell( const std::string& aText )
{
    static const std::set<std::string> types = {
        "I", "O", "I/O", "IO", "B", "P", "S", "G", "A", "AI", "AO", "AIO", "PWR", "POWER", "GROUND", "INPUT",
        "OUTPUT", "BIDIRECTIONAL", "SUPPLY", "ANALOG", "DIGITAL", "OD", "OC", "I/OD", "DI", "DO", "DIO", "-",
        "Z", "I/O/Z", "IN", "OUT", "INOUT", "PD", "PU", "I/O/PD", "I/O/PU", "IPU", "IPD", "AIN", "AOUT", "AI/O",
        "D", "DIGITAL I/O", "DIGITAL IN", "DIGITAL OUT", "I/O/5VT", "I/O/A", "I/O/FT", "FT", "TT", "TC", "DIGITAL INPUT", "DIGITAL OUTPUT", "ANALOG INPUT", "ANALOG OUTPUT", "POWER SUPPLY",
        "I/O/A", "TRI", "HIGH-Z", "POWER/GROUND", "P/G", "PS", "PI", "PO", "OPEN DRAIN"
    };
    std::string t = upper( trim( aText ) );

    while( !t.empty() && ( t.back() == ')' || isdigit( (unsigned char) t.back() ) ) && t.find( '(' ) != std::string::npos )
        t = trim( t.substr( 0, t.find( '(' ) ) );

    return types.count( t ) > 0;
}

struct COLUMN
{
    double x0, x1;
    int    numbers = 0, names = 0, types = 0, bga = 0, cells = 0, dashes = 0, longText = 0;
    std::string header;
};

struct TABLE
{
    int                     page;
    std::vector<COLUMN>     cols;
    std::vector<int>        numberCols;
    int                     nameCol = -1, typeCol = -1, descCol = -1;
    // rows: for each number column, the numbers; the name, type and description
    struct ROW
    {
        std::vector<std::string> numbers;
        std::string              name, type, desc;
    };
    std::vector<ROW>        rows;
};


int columnOf( const std::vector<COLUMN>& aCols, double x0, double x1 )
{
    int    best = -1;
    double bestOverlap = 0;

    for( size_t i = 0; i < aCols.size(); i++ )
    {
        double o = std::min( x1, aCols[i].x1 ) - std::max( x0, aCols[i].x0 );

        if( o > bestOverlap )
        {
            bestOverlap = o;
            best = (int) i;
        }
    }

    if( best < 0 )
    {
        // no overlap: the nearest column within a few points
        double nearest = 6;

        for( size_t i = 0; i < aCols.size(); i++ )
        {
            double d = std::max( aCols[i].x0 - x1, x0 - aCols[i].x1 );

            if( d < nearest )
            {
                nearest = d;
                best = (int) i;
            }
        }
    }

    return best;
}


bool nameCell( const std::string& aText );


/// Glues the lines of a wrapped cell: "PC14-" + "OSC32_IN", "PH0-OSC_IN" + "(PH0)".
std::string joinWrapped( const std::vector<std::string>& aParts, bool aName )
{
    std::string out;

    for( const std::string& p0 : aParts )
    {
        std::string p = trim( p0 );

        if( p.empty() )
            continue;

        if( out.empty() )
            out = p;
        else if( aName && ( out.back() == '-' || out.back() == '_' || out.back() == '/' || p[0] == '_' ) )
            out += p;
        else
            out += " " + p;
    }

    return out;
}


/// The pin name from a name cell: the part before a bracketed "(function after reset)" note.
std::string cleanName( const std::string& aName )
{
    std::string n = trim( aName );
    size_t      paren = n.find( " (" );

    if( paren == std::string::npos )
        paren = n.find( '(' );

    if( paren != std::string::npos && paren > 0 )
        n = trim( n.substr( 0, paren ) );

    // footnote marks ("VDD(1)" is cut above); trailing "*"
    while( !n.empty() && ( n.back() == '*' || n.back() == ',' ) )
        n.pop_back();

    // a name and then words of another cell ("PA10 Alternate function"): the name
    size_t sp = n.find( ' ' );

    if( sp != std::string::npos && nameCell( n.substr( 0, sp ) ) )
    {
        std::string kept = n.substr( 0, sp );
        size_t      at = sp;

        while( at < n.size() )
        {
            size_t      next = n.find( ' ', at + 1 );
            std::string word = n.substr( at + 1, next == std::string::npos ? std::string::npos : next - at - 1 );

            if( !nameCell( word ) )
                break;

            kept += " " + word;
            at = next == std::string::npos ? n.size() : next;
        }

        n = kept;
    }

    return n;
}


std::vector<TABLE> pinTables( const PAGE_LAYOUT& aPage, int aPageNo )
{
    std::vector<TABLE> out;
    const auto&        lines = aPage.lines;

    // anchor lines: a pin-number cell and a name cell
    std::vector<int> anchors;

    for( size_t i = 0; i < lines.size(); i++ )
    {
        int nums = 0, names = 0;

        for( const CELL& c : lines[i].cells )
        {
            bool bga;

            if( !pinNumbers( c.text ).empty() && ( pinNumberToken( trim( c.text ), bga ) || c.text.find( ',' ) != std::string::npos
                                                   || c.text.find( '-' ) != std::string::npos ) )
                nums++;
            else if( nameCell( c.text ) )
                names++;
        }

        if( nums >= 1 && names >= 1 && lines[i].cells.size() >= 2 )
            anchors.push_back( (int) i );
    }

    if( anchors.size() < 3 )
        return out;

    // runs of anchors close together are one table
    std::vector<std::vector<int>> groups;

    for( int a : anchors )
    {
        if( !groups.empty() && lines[a].y - lines[groups.back().back()].y < 120 )
            groups.back().push_back( a );
        else
            groups.push_back( { a } );
    }

    for( const std::vector<int>& g : groups )
    {
        if( g.size() < 3 )
            continue;

        // the columns: the cells of the anchor lines, merged where they overlap
        std::vector<COLUMN> cols;

        for( int a : g )
        {
            for( const CELL& c : lines[a].cells )
            {
                int k = -1;

                for( size_t i = 0; i < cols.size(); i++ )
                    if( std::min( c.x1, cols[i].x1 ) - std::max( c.x0, cols[i].x0 ) > -1 )
                    {
                        k = (int) i;
                        break;
                    }

                if( k < 0 )
                {
                    cols.push_back( { c.x0, c.x1 } );
                    k = (int) cols.size() - 1;
                }
                else
                {
                    cols[k].x0 = std::min( cols[k].x0, c.x0 );
                    cols[k].x1 = std::max( cols[k].x1, c.x1 );
                }
            }
        }

        // merging can join two columns through a wide cell: join overlapping columns again
        std::sort( cols.begin(), cols.end(), []( const COLUMN& a, const COLUMN& b ) { return a.x0 < b.x0; } );
        std::vector<COLUMN> merged;

        for( const COLUMN& c : cols )
        {
            if( !merged.empty() && c.x0 < merged.back().x1 - 0.5 )
                merged.back().x1 = std::max( merged.back().x1, c.x1 );
            else
                merged.push_back( c );
        }

        cols = merged;

        for( int a : g )
        {
            std::set<int> named;   // a column counts one name per row

            for( const CELL& c : lines[a].cells )
            {
                int k = columnOf( cols, c.x0, c.x1 );

                if( k < 0 )
                    continue;

                bool bga = false;
                std::string t = trim( c.text );
                cols[k].cells++;

                if( isDash( t ) )
                    cols[k].dashes++;
                else if( !pinNumbers( t ).empty() )
                {
                    cols[k].numbers++;
                    pinNumberToken( t, bga );

                    if( bga )
                        cols[k].bga++;
                }
                else if( typeCell( t ) )
                    cols[k].types++;
                else if( nameCell( t ) && !named.count( k ) )
                {
                    cols[k].names++;
                    named.insert( k );
                }

                if( t.size() > 24 || std::count( t.begin(), t.end(), ' ' ) > 2 )
                    cols[k].longText++;
            }
        }

        TABLE tab;
        tab.page = aPageNo;
        int n = (int) g.size();

        for( size_t i = 0; i < cols.size(); i++ )
        {
            const COLUMN& c = cols[i];

            // a number column: numbers (or dashes for packages without the pin) in most rows, some real numbers;
            // a column of balls only counts when it is not mostly names
            if( c.numbers + c.dashes >= n * 0.7 && c.numbers >= std::max( 2, n / 4 )
                && !( c.bga > 0 && c.names > c.numbers ) )
                tab.numberCols.push_back( (int) i );
        }

        // the name column: the most names, not a number column
        int best = 0;

        for( size_t i = 0; i < cols.size(); i++ )
        {
            if( std::find( tab.numberCols.begin(), tab.numberCols.end(), (int) i ) != tab.numberCols.end() )
                continue;

            // the most names; of equals the one nearest the pin numbers
            if( cols[i].names > best
                || ( cols[i].names == best && best > 0 && tab.nameCol >= 0 && !tab.numberCols.empty()
                     && std::fabs( cols[i].x0 - cols[tab.numberCols[0]].x1 )
                                < std::fabs( cols[tab.nameCol].x0 - cols[tab.numberCols[0]].x1 ) ) )
            {
                best = cols[i].names;
                tab.nameCol = (int) i;
            }
        }

        if( tab.numberCols.empty() || tab.nameCol < 0 || best < n * 0.3 )
            continue;

        best = 0;

        for( size_t i = 0; i < cols.size(); i++ )
            if( (int) i != tab.nameCol && cols[i].types > best && cols[i].types >= n * 0.4 )
            {
                best = cols[i].types;
                tab.typeCol = (int) i;
            }

        best = 0;

        for( size_t i = 0; i < cols.size(); i++ )
            if( (int) i != tab.nameCol && (int) i != tab.typeCol && cols[i].longText > best
                && std::find( tab.numberCols.begin(), tab.numberCols.end(), (int) i ) == tab.numberCols.end() )
            {
                best = cols[i].longText;
                tab.descCol = (int) i;
            }

        // the column headings: words above the first anchor, within the column (horizontal and rotated)
        double firstY = lines[g.front()].y;
        double headTop = firstY - 140;

        // stop at a line far above that spans the page (a paragraph or the table title)
        for( int i = g.front() - 1; i >= 0; i-- )
        {
            if( lines[i].y < headTop )
                break;

            if( lines[i].cells.size() == 1 && lines[i].cells[0].x1 - lines[i].cells[0].x0 > 250 )
            {
                headTop = lines[i].y + 1;
                break;
            }

            // "Table 16." titles end the heading too
            std::string t0 = lower( lines[i].cells[0].text );

            if( t0.rfind( "table", 0 ) == 0 && lines[i].cells.size() <= 2 )
            {
                headTop = lines[i].y + 1;
                break;
            }
        }

        // the lines between the heading and the first anchor that are not rows
        for( size_t ci = 0; ci < cols.size(); ci++ )
        {
            std::vector<std::pair<double, std::string>> parts;

            for( int i = g.front() - 1; i >= 0; i-- )
            {
                if( lines[i].y < headTop )
                    break;

                for( const CELL& c : lines[i].cells )
                {
                    double o = std::min( c.x1, cols[ci].x1 + 4 ) - std::max( c.x0, cols[ci].x0 - 4 );

                    double cc = ( c.x0 + c.x1 ) / 2;
                    bool   inside = cc >= cols[ci].x0 - 12 && cc <= cols[ci].x1 + 12;

                    if( o > 0 && o >= 0.3 * std::min( c.x1 - c.x0, cols[ci].x1 - cols[ci].x0 + 8 )
                        && ( inside || c.x1 - c.x0 < 3 * ( cols[ci].x1 - cols[ci].x0 + 8 ) ) )
                        parts.push_back( { lines[i].y, c.text } );
                }
            }

            for( const VPHRASE& v : aPage.vertical )
            {
                double cx = ( v.x0 + v.x1 ) / 2;

                if( v.bottom <= firstY && v.top >= headTop - 40 && cx >= cols[ci].x0 - 6 && cx <= cols[ci].x1 + 6 )
                    parts.push_back( { v.top, v.text } );
            }

            std::sort( parts.begin(), parts.end(),
                       []( const auto& a, const auto& b ) { return a.first < b.first; } );

            for( const auto& p : parts )
                cols[ci].header += ( cols[ci].header.empty() ? "" : " " ) + p.second;
        }

        // the rows: each anchor with the words of the name and description columns closest to it
        std::vector<double> ys;

        for( int a : g )
            ys.push_back( lines[a].y );

        std::vector<std::vector<std::string>> nameParts( n ), descParts( n );
        double rowStep = n > 1 ? ( ys.back() - ys.front() ) / ( n - 1 ) : 20;

        for( size_t li = g.front() > 0 ? g.front() - 1 : 0; li < lines.size(); li++ )
        {
            const LINE& l = lines[li];

            if( l.y < ys.front() - rowStep * 0.8 )
                continue;

            if( l.y > ys.back() + rowStep * 1.5 )
                break;

            // the anchor this line belongs to: the nearest, preferring the one above for description text
            int    k = 0;
            double bestD = 1e18;

            for( int i = 0; i < n; i++ )
            {
                double d = std::fabs( ys[i] - l.y );

                if( d < bestD )
                {
                    bestD = d;
                    k = i;
                }
            }

            // above the first row: only lines that are nothing but a name (the heading is not)
            if( l.y < ys.front() - 1 )
            {
                bool onlyName = true;

                for( const CELL& c : l.cells )
                    onlyName &= columnOf( cols, c.x0, c.x1 ) == tab.nameCol && nameCell( c.text );

                if( !onlyName )
                    continue;
            }

            for( const CELL& c : l.cells )
            {
                int col = columnOf( cols, c.x0, c.x1 );

                if( col == tab.nameCol && bestD < rowStep * 1.2 )
                    nameParts[k].push_back( c.text );
                else if( col == tab.descCol )
                {
                    // description text runs on below its row: give it to the row above it
                    int j = k;

                    if( l.y < ys[k] && k > 0 && ys[k] - l.y > 3 && !std::count( g.begin(), g.end(), (int) li ) )
                        j = k - 1;

                    descParts[j].push_back( c.text );
                }
            }
        }

        for( int i = 0; i < n; i++ )
        {
            const LINE& l = lines[g[i]];
            TABLE::ROW  row;
            row.numbers.assign( tab.numberCols.size(), std::string() );

            for( const CELL& c : l.cells )
            {
                int col = columnOf( cols, c.x0, c.x1 );

                for( size_t k = 0; k < tab.numberCols.size(); k++ )
                    if( col == tab.numberCols[k] )
                        row.numbers[k] = trim( c.text );

                if( col == tab.typeCol )
                    row.type = trim( c.text );
            }

            row.name = cleanName( joinWrapped( nameParts[i], true ) );
            row.desc = joinWrapped( descParts[i], false );

            if( !row.name.empty() )
                tab.rows.push_back( row );
        }

        tab.cols = cols;

        if( getenv( "JX_DATASHEET_DEBUG" ) )
        {
            fprintf( stderr, "page %d table: %d anchors, number cols", aPageNo, n );

            for( int k : tab.numberCols )
                fprintf( stderr, " %d", k );

            fprintf( stderr, " name %d type %d desc %d\n", tab.nameCol, tab.typeCol, tab.descCol );

            for( size_t i = 0; i < cols.size(); i++ )
                fprintf( stderr, "  col %zu [%.1f %.1f] num %d dash %d name %d type %d long %d '%s'\n", i, cols[i].x0,
                         cols[i].x1, cols[i].numbers, cols[i].dashes, cols[i].names, cols[i].types, cols[i].longText,
                         cols[i].header.c_str() );
        }

        out.push_back( tab );
    }

    return out;
}


/// The pin numbers written beside names in a pinout drawing ("I/O1  1      6  I/O1").
PIN_SET pinoutDrawing( const PAGE_LAYOUT& aPage, int aPageNo )
{
    PIN_SET out;
    // by the size of the numbers: a drawing's labels share one size, the page's prose another
    std::map<int, std::map<int, std::string>> bySize;
    std::map<int, std::set<int>>              clash;

    for( const LINE& l : aPage.lines )
    {
        // single words here: a drawing's labels stand apart
        const std::vector<const PDF_WORD*>& w = l.words;

        for( size_t i = 0; i < w.size(); i++ )
        {
            if( !allDigits( w[i]->text ) || w[i]->text.size() > 3 )
                continue;

            int         num = atoi( w[i]->text.c_str() );
            std::string name;
            double      gap = 1e9;
            auto        label = [&]( const PDF_WORD* x )
            {
                return nameCell( x->text ) && !typeCell( x->text ) && std::fabs( x->y - w[i]->y ) < w[i]->size * 0.5
                       && x->size < w[i]->size * 1.6 && x->size > w[i]->size * 0.6;
            };

            if( i > 0 && label( w[i - 1] ) )
            {
                double g = w[i]->x0 - w[i - 1]->x1;

                if( g > 0 && g < w[i]->size * 4 )
                {
                    gap = g;
                    name = w[i - 1]->text;
                }
            }

            if( i + 1 < w.size() && label( w[i + 1] ) )
            {
                double g = w[i + 1]->x0 - w[i]->x1;

                if( g > 0 && g < w[i]->size * 4 && g < gap )
                {
                    // the neighbour on this side is closer, unless it is itself next to a number
                    bool taken = i + 2 < w.size() && allDigits( w[i + 2]->text ) && w[i + 2]->x0 - w[i + 1]->x1 < g;

                    if( !taken || name.empty() )
                        name = w[i + 1]->text;
                }
            }

            if( name.empty() || num < 1 || num > 999 )
                continue;

            int size = (int) std::lround( w[i]->size * 2 );
            auto& pins = bySize[size];

            if( pins.count( num ) && pins[num] != name )
                clash[size].insert( num );

            pins[num] = name;
        }
    }

    for( auto& [size, pins] : bySize )
    {
        if( pins.size() < 3 || !clash[size].empty() )
            continue;

        // a pinout: 1..N with nothing missing
        int n = pins.rbegin()->first;

        if( (int) pins.size() != n || pins.begin()->first != 1 || n <= (int) out.pins.size() )
            continue;

        out = PIN_SET();
        out.label = "Pinout drawing";
        out.source = "pinout drawing, page " + std::to_string( aPageNo );
        out.page = aPageNo;

        for( const auto& [num, name] : pins )
            out.pins.push_back( { std::to_string( num ), cleanName( name ), "", "" } );
    }

    return out;
}

} // anonymous namespace


std::string PackageKey( const std::string& aName )
{
    std::vector<MENTION> m = findPackages( aName );

    if( !m.empty() )
        return m[0].key;

    return upper( noDash( aName ) );
}


int MatchPinSet( const DATASHEET_INFO& aInfo, const PACKAGE_INFO& aPackage )
{
    // a heading naming the package
    for( size_t i = 0; i < aInfo.pinSets.size(); i++ )
        if( !aInfo.pinSets[i].key.empty() && aInfo.pinSets[i].key == aPackage.key )
            return (int) i;

    // a heading naming the same family and count in other words ("QFN32" and "VQFN32")
    for( size_t i = 0; i < aInfo.pinSets.size(); i++ )
    {
        std::vector<MENTION> m = findPackages( aInfo.pinSets[i].label );

        if( !m.empty() && m[0].family == aPackage.family && m[0].pins == aPackage.pins )
            return (int) i;
    }

    // a set with as many pins (the exposed pad may be in it or not)
    int best = -1;

    for( size_t i = 0; i < aInfo.pinSets.size(); i++ )
    {
        std::set<std::string> nums;

        for( const PIN& p : aInfo.pinSets[i].pins )
            if( p.number != "EP" )
                nums.insert( p.number );

        if( std::abs( (int) nums.size() - aPackage.pins ) <= 1 )
        {
            // with a heading that names another package it is not this one
            std::vector<MENTION> m = findPackages( aInfo.pinSets[i].label );

            if( !m.empty() && m[0].key != aPackage.key )
                continue;

            if( best < 0 )
                best = (int) i;
        }
    }

    return best;
}


namespace
{

std::string headingKey( const std::string& aText )
{
    std::string out;

    for( char c : aText )
        if( isalnum( (unsigned char) c ) )
            out += (char) tolower( (unsigned char) c );

    return out;
}


/// A table on the next page goes on from this one when its number columns are headed the same (or not at all).
bool sameHeadings( const TABLE& a, const TABLE& b )
{
    for( size_t k = 0; k < a.numberCols.size() && k < b.numberCols.size(); k++ )
    {
        std::string ha = headingKey( a.cols[a.numberCols[k]].header );
        std::string hb = headingKey( b.cols[b.numberCols[k]].header );

        if( !ha.empty() && !hb.empty() && ha.find( hb ) == std::string::npos && hb.find( ha ) == std::string::npos )
            return false;
    }

    return true;
}


/// A pin table names itself: a heading with "pin", "ball", "no." or a package over the numbers, or "name" /
/// "signal" / "symbol" over the names.
bool pinHeadings( const TABLE& t )
{
    auto has = []( const std::string& h, std::initializer_list<const char*> words )
    {
        std::string l = lower( h );

        for( const char* w : words )
        {
            size_t at = l.find( w );

            while( at != std::string::npos )
            {
                bool start = at == 0 || !isalpha( (unsigned char) l[at - 1] );

                if( start )
                    return true;

                at = l.find( w, at + 1 );
            }
        }

        return false;
    };

    for( int k : t.numberCols )
    {
        const std::string& h = t.cols[k].header;

        if( has( h, { "pin", "ball", "no", "number", "#", "terminal", "lead", "location", "pad" } )
            || !findPackages( h ).empty() )
            return true;
    }

    return t.nameCol >= 0 && has( t.cols[t.nameCol].header, { "name", "signal", "symbol", "pin", "function", "mnemonic" } );
}

} // anonymous namespace


DATASHEET_INFO ReadDatasheet( const PDF_TEXT& aText )
{
    DATASHEET_INFO info;
    info.pageCount = aText.pageCount;

    std::map<std::string, PACKAGE_INFO> packages;
    std::vector<std::string>            order;
    std::vector<TABLE>                  tables;
    std::vector<PIN_SET>                drawings;

    struct PENDING_DIMS
    {
        int                        page;
        std::map<std::string, DIM> dims;
        std::string                key;   // the package named above it
    };

    std::vector<PENDING_DIMS> dimSets;
    std::string               lastKey;   // the last package named, for a dimension table under it

    for( size_t pi = 0; pi < aText.pages.size(); pi++ )
    {
        int         pageNo = (int) pi + 1;
        PAGE_LAYOUT page = layout( aText.pages[pi] );

        // the part: the biggest word with letters and digits on the first page
        if( pi == 0 )
        {
            double best = 0;

            for( const PDF_WORD& w : aText.pages[pi].words )
            {
                bool letter = false, digit = false;

                for( char c : w.text )
                {
                    letter |= isalpha( (unsigned char) c ) != 0;
                    digit |= isdigit( (unsigned char) c ) != 0;
                }

                std::string t = w.text.substr( 0, w.text.find( '/' ) );

                if( letter && digit && t.size() >= 4 && t.size() <= 24 && w.size > best
                    && w.text.find( "www" ) == std::string::npos && isalpha( (unsigned char) t[0] ) )
                {
                    best = w.size;
                    info.part = t;
                }
            }
        }

        // packages named on the page, in order down the page (dimension tables take the one above them)
        struct PLACED
        {
            double      y;
            std::string key;
        };

        std::vector<PLACED> placed;

        auto note = [&]( const std::string& aLine, double aY )
        {
            std::vector<MENTION> found = findPackages( aLine );

            for( const MENTION& m : found )
            {
                PACKAGE_INFO& p = packages[m.key];

                if( p.key.empty() )
                {
                    p.key = m.key;
                    p.name = m.name;
                    p.family = m.family;
                    p.familyWord = m.word;
                    p.pins = m.pins;
                    order.push_back( m.key );
                }

                p.mentions++;

                if( p.pages.empty() || p.pages.back() != pageNo )
                    p.pages.push_back( pageNo );

                double bx, by;

                if( found.size() == 1 && !p.bodyX && findBody( aLine, bx, by ) )
                {
                    p.bodyX = bx;
                    p.bodyY = by;
                }

                if( found.size() == 1 && !p.pitch )
                    p.pitch = findPitch( aLine, p.bodyX, p.bodyY );

                placed.push_back( { aY, m.key } );
            }
        };

        for( const LINE& l : page.lines )
            note( l.text(), l.y );

        for( const VPHRASE& v : page.vertical )
            note( v.text, v.bottom );

        std::sort( placed.begin(), placed.end(), []( const PLACED& a, const PLACED& b ) { return a.y < b.y; } );

        for( const DIM_BLOCK& b : dimBlocks( page ) )
        {
            std::string key = lastKey;

            for( const PLACED& p : placed )
                if( p.y < b.top )
                    key = p.key;

            if( key.empty() && !placed.empty() )
                key = placed.front().key;

            dimSets.push_back( { pageNo, b.dims, key } );
        }

        if( !placed.empty() )
            lastKey = placed.back().key;

        for( TABLE& t : pinTables( page, pageNo ) )
            tables.push_back( std::move( t ) );

        PIN_SET d = pinoutDrawing( page, pageNo );

        if( !d.pins.empty() )
            drawings.push_back( d );
    }

    // dimension tables to their packages (the first table for a package wins)
    for( const PENDING_DIMS& d : dimSets )
    {
        if( d.key.empty() || !packages.count( d.key ) )
            continue;

        PACKAGE_INFO& p = packages[d.key];

        if( p.dimsPage )
            continue;

        p.dims = d.dims;
        p.dimsPage = d.page;
    }

    // tables continued over pages: same number of number columns, on the next page
    std::vector<std::vector<const TABLE*>> chains;

    for( const TABLE& t : tables )
    {
        bool joined = false;

        if( !chains.empty() )
        {
            const TABLE* last = chains.back().back();

            if( ( t.page == last->page + 1 || t.page == last->page )
                && t.numberCols.size() == last->numberCols.size()
                && sameHeadings( *last, t ) )
            {
                chains.back().push_back( &t );
                joined = true;
            }
        }

        if( !joined )
            chains.push_back( { &t } );
    }

    for( const auto& chain : chains )
    {
        const TABLE* first = chain.front();

        for( size_t k = 0; k < first->numberCols.size(); k++ )
        {
            PIN_SET set;
            std::string header;

            for( const TABLE* t : chain )
            {
                header = trim( t->cols[t->numberCols[k]].header );

                if( !header.empty() )
                    break;
            }

            set.label = header.empty() ? "Pin" : header;

            // register maps and characteristics tables have numbered rows too
            {
                std::string lh = lower( header );
                bool        reject = false;

                for( const char* w : { "bit", "offset", "address", "interrupt", "min", "max", "typ", "irq", "vector",
                                       "register", "value", "default" } )
                {
                    size_t at = lh.find( w );

                    if( at != std::string::npos && ( at == 0 || !isalpha( (unsigned char) lh[at - 1] ) )
                        && ( at + strlen( w ) >= lh.size() || !isalpha( (unsigned char) lh[at + strlen( w )] ) ) )
                        reject = true;
                }

                if( reject )
                    continue;
            }
            set.page = first->page;
            set.source = chain.size() > 1 || chain.back()->page != first->page
                                 ? "table, pages " + std::to_string( first->page ) + "-"
                                           + std::to_string( chain.back()->page )
                                 : "table, page " + std::to_string( first->page );
            std::vector<MENTION> m = findPackages( set.label );
            set.key = m.empty() ? std::string() : m[0].key;
            std::set<std::string> seen;

            for( const TABLE* t : chain )
            {
                for( const TABLE::ROW& r : t->rows )
                {
                    for( const std::string& num : pinNumbers( r.numbers[k] ) )
                    {
                        if( seen.count( num ) )
                            continue;

                        seen.insert( num );
                        bool bga = false;
                        pinNumberToken( num, bga );
                        set.bga |= bga;
                        set.pins.push_back( { num, r.name, r.type, r.desc } );
                    }
                }
            }

            // a pin table: several distinct pins, numbers that cover most of 1..N (or balls)
            int maxNum = 0, ints = 0;

            for( const PIN& p : set.pins )
                if( allDigits( p.number ) )
                {
                    ints++;
                    maxNum = std::max( maxNum, atoi( p.number.c_str() ) );
                }

            // pins are listed upwards (register bits count down)
            int up = 0, down = 0, prev = -1;

            for( const PIN& p : set.pins )
                if( allDigits( p.number ) )
                {
                    int v = atoi( p.number.c_str() );

                    if( prev >= 0 )
                        ( v > prev ? up : down )++;

                    prev = v;
                }

            set.named = false;

            for( const TABLE* t : chain )
                set.named |= pinHeadings( *t );

            bool ok = set.pins.size() >= 4
                      && ( set.bga || ( maxNum >= 4 && ints >= 0.6 * maxNum && up >= down ) );

            // a heading that is a whole paragraph: keep the package it names, else its last words
            if( set.label.size() > 40 )
                set.label = m.empty() ? set.label.substr( set.label.size() - 40 ) : m[0].name;

            if( ok )
                info.pinSets.push_back( set );
        }
    }

    for( PIN_SET& d : drawings )
    {
        // a drawing that repeats a table's pins adds nothing
        bool dup = false;

        for( const PIN_SET& s : info.pinSets )
            if( s.pins.size() == d.pins.size() )
                dup = true;

        if( !dup )
            info.pinSets.push_back( d );
    }

    // tables that say they are pin tables win over tables that only look like one
    if( std::any_of( info.pinSets.begin(), info.pinSets.end(), []( const PIN_SET& s ) { return s.named; } ) )
        info.pinSets.erase( std::remove_if( info.pinSets.begin(), info.pinSets.end(),
                                            []( const PIN_SET& s ) { return !s.named && s.label != "Pinout drawing"; } ),
                            info.pinSets.end() );

    // a set headed by a pin name is a pinout figure read as a table
    {
        std::set<std::string> names;

        for( const PIN_SET& s : info.pinSets )
            for( const PIN& p : s.pins )
                names.insert( p.name );

        info.pinSets.erase( std::remove_if( info.pinSets.begin(), info.pinSets.end(),
                                            [&]( const PIN_SET& s )
                                            { return s.key.empty() && names.count( s.label ) && s.label != "Pin"; } ),
                            info.pinSets.end() );
    }

    // one set per package heading: the one with the most pins (a pinout figure read as a table has fewer)
    {
        std::vector<PIN_SET> kept;

        for( PIN_SET& s : info.pinSets )
        {
            bool better = false;

            for( PIN_SET& k : kept )
                if( !s.key.empty() && k.key == s.key )
                {
                    if( s.pins.size() > k.pins.size() )
                        k = s;

                    better = true;
                }

            if( !better )
                kept.push_back( s );
        }

        info.pinSets = kept;
    }

    // the most pins first, then the first in the file
    std::stable_sort( info.pinSets.begin(), info.pinSets.end(),
                      []( const PIN_SET& a, const PIN_SET& b )
                      {
                          bool at = a.label != "Pinout drawing", bt = b.label != "Pinout drawing";

                          if( at != bt )
                              return at;

                          return a.pins.size() > b.pins.size();
                      } );

    for( const std::string& k : order )
        info.packages.push_back( packages[k] );

    // packages with a dimension table or a pin list first, then by mentions
    auto score = [&]( const PACKAGE_INFO& p )
    {
        int s = p.mentions;

        if( p.dimsPage )
            s += 20;

        if( MatchPinSet( info, p ) >= 0 )
            s += 20;

        return s;
    };

    std::stable_sort( info.packages.begin(), info.packages.end(),
                      [&]( const PACKAGE_INFO& a, const PACKAGE_INFO& b ) { return score( a ) > score( b ); } );

    return info;
}

} // namespace DATASHEET
