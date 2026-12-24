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

// The first four wizards are a line-for-line port of server/web/domains/pcb/plugins/ipc7351.ts: keep the two in
// step (tools/wasm-engine/compare/ipc-compare.cjs builds every wizard on both and compares the text).
//
//   Z = Lmin + 2 Jt + √(CL² + F² + P²)                      outer pad edge to edge
//   G = Smax,rms − 2 Jh − √(CS,rms² + F² + P²)               inner pad edge to edge
//   X = Wmin + 2 Js + √(CW² + F² + P²)                      pad width

#include <datasheet/ipc7351.h>

#include <algorithm>
#include <charconv>
#include <cmath>
#include <functional>

namespace DATASHEET
{

std::string JsNum( double v )
{
    if( std::isnan( v ) )
        return "NaN";

    if( std::isinf( v ) )
        return v > 0 ? "Infinity" : "-Infinity";

    if( v == 0 )
        return "0";

    char   buf[64];
    double a = std::fabs( v );

    if( a >= 1e-6 && a < 1e21 )
    {
        auto r = std::to_chars( buf, buf + sizeof( buf ), v, std::chars_format::fixed );
        return std::string( buf, r.ptr );
    }

    auto        r = std::to_chars( buf, buf + sizeof( buf ), v, std::chars_format::scientific );
    std::string s( buf, r.ptr );
    size_t      e = s.find( 'e' );
    std::string mant = s.substr( 0, e ), ex = s.substr( e + 1 );
    char        sign = ex[0] == '-' ? '-' : '+';
    size_t      k = ( ex[0] == '-' || ex[0] == '+' ) ? 1 : 0;

    while( k + 1 < ex.size() && ex[k] == '0' )
        k++;

    return mant + "e" + sign + ex.substr( k );
}

namespace
{

/// Math.round: to the nearest, halves up.
double jsRound( double x )
{
    double r = std::floor( x );

    if( x - r >= 0.5 )
        r += 1;

    return r;
}

struct GOALS
{
    double toe, heel, side, court;
};

enum LEVEL { LM = 0, LN = 1, LL = 2 };

// IPC-7351B fillet goals (Tables 3-2 to 3-17), mm, by family and density level (M, N, L)
const GOALS GULL[3] = { { 0.55, 0.45, 0.05, 0.5 }, { 0.35, 0.35, 0.03, 0.25 }, { 0.15, 0.25, 0.01, 0.1 } };
const GOALS GULL_FINE[3] = { { 0.55, 0.45, 0.01, 0.5 }, { 0.35, 0.35, -0.02, 0.25 }, { 0.15, 0.25, -0.04, 0.1 } };
const GOALS CHIP[3] = { { 0.55, 0.0, 0.05, 0.5 }, { 0.35, 0.0, 0.0, 0.25 }, { 0.15, 0.0, -0.05, 0.1 } };
const GOALS CHIP_SMALL[3] = { { 0.3, 0.0, 0.05, 0.2 }, { 0.2, 0.0, 0.0, 0.15 }, { 0.1, 0.0, -0.05, 0.1 } };
const GOALS NO_LEAD[3] = { { 0.4, 0.0, 0.05, 0.5 }, { 0.3, 0.0, 0.0, 0.25 }, { 0.2, 0.0, -0.05, 0.1 } };

const double F = 0.05, P = 0.025;

double up( double v, double g = 0.05 )
{
    return std::ceil( v / g - 1e-9 ) * g;
}

double down( double v, double g = 0.05 )
{
    return std::floor( v / g + 1e-9 ) * g;
}

double r3( double v )
{
    return jsRound( v * 1000 ) / 1000;
}

struct LAND
{
    double Z, G, X, padLen, centre;
};

LAND landPattern( double Lmin, double Lmax, double Tmin, double Tmax, double Wmin, double Wmax, const GOALS& goals )
{
    double CL = Lmax - Lmin, CT = Tmax - Tmin, CW = Wmax - Wmin;
    double Smin = Lmin - 2 * Tmax, Smax = Lmax - 2 * Tmin;
    double CS = Smax - Smin, CSrms = std::sqrt( CL * CL + 2 * CT * CT ), SmaxRms = Smax - ( CS - CSrms ) / 2;
    double Z = up( Lmin + 2 * goals.toe + std::sqrt( CL * CL + F * F + P * P ) );
    double G = down( SmaxRms - 2 * goals.heel - std::sqrt( CSrms * CSrms + F * F + P * P ) );

    if( G < 0 )
        G = 0;

    double X = up( Wmin + 2 * goals.side + std::sqrt( CW * CW + F * F + P * P ) );
    return { r3( Z ), r3( G ), r3( X ), r3( ( Z - G ) / 2 ), r3( ( Z + G ) / 4 ) };
}

// ---------------------------------------------------------------- footprint text

struct PAD
{
    std::string name;
    double      x, y, w, h;
    std::string shape;        // "roundrect" (default), "rect", "circle"
    bool        paste = true;
    std::string layers;       // empty: from paste
    double      drill = 0;    // through hole
};

struct BUILT
{
    std::string              name, descr, tags;
    std::vector<PAD>         pads;
    double                   bodyW, bodyH;
    std::vector<std::string> extraFab;
    bool                     pin1;
    bool                     smd;
    double                   height;
};

std::string q( const std::string& s )
{
    std::string out = "\"";

    for( char c : s )
    {
        if( c == '\\' )
            out += "\\\\";
        else if( c == '"' )
            out += "\\\"";
        else
            out += c;
    }

    return out + "\"";
}

std::string n( double v )
{
    return JsNum( r3( v ) );
}

std::string line( double x1, double y1, double x2, double y2, const std::string& layer, double w )
{
    return "(fp_line (start " + n( x1 ) + " " + n( y1 ) + ") (end " + n( x2 ) + " " + n( y2 ) + ") (stroke (width "
           + JsNum( w ) + ") (type solid)) (layer " + q( layer ) + "))";
}


/// The .kicad_mod text of a built pattern: pads, Fab body with a pin 1 chamfer, silkscreen clear of the pads, the
/// courtyard.
std::string footprintText( const BUILT& b, double court )
{
    double bw = b.bodyW, bh = b.bodyH;
    double hx = bw / 2, hy = bh / 2;
    double x0 = -hx, y0 = -hy, x1 = hx, y1 = hy;

    for( const PAD& p : b.pads )
    {
        x0 = std::min( x0, p.x - p.w / 2 );
        x1 = std::max( x1, p.x + p.w / 2 );
        y0 = std::min( y0, p.y - p.h / 2 );
        y1 = std::max( y1, p.y + p.h / 2 );
    }

    double cx0 = down( x0 - court, 0.05 ), cy0 = down( y0 - court, 0.05 ), cx1 = up( x1 + court, 0.05 ),
           cy1 = up( y1 + court, 0.05 );
    std::vector<std::string> out;
    out.push_back( "(footprint " + q( b.name ) );
    out.push_back( "\t(layer \"F.Cu\")" );
    out.push_back( "\t(descr " + q( b.descr ) + ")" );
    out.push_back( "\t(tags " + q( b.tags ) + ")" );
    out.push_back( "\t(property \"Reference\" \"REF**\" (at 0 " + n( cy0 - 1 )
                   + " 0) (layer \"F.SilkS\") (effects (font (size 1 1) (thickness 0.15))))" );
    out.push_back( "\t(property \"Value\" " + q( b.name ) + " (at 0 " + n( cy1 + 1 )
                   + " 0) (layer \"F.Fab\") (effects (font (size 1 1) (thickness 0.15))))" );
    out.push_back( std::string( "\t(attr " ) + ( b.smd ? "smd" : "through_hole" ) + ")" );
    // Fab: the body with a 1 mm (or a quarter of the short side) chamfer at pin 1
    double ch = std::min( 1.0, std::min( bw, bh ) / 4 );

    if( b.pin1 )
        out.push_back( "\t(fp_poly (pts (xy " + n( -hx + ch ) + " " + n( -hy ) + ") (xy " + n( hx ) + " " + n( -hy )
                       + ") (xy " + n( hx ) + " " + n( hy ) + ") (xy " + n( -hx ) + " " + n( hy ) + ") (xy " + n( -hx )
                       + " " + n( -hy + ch ) + ")) (stroke (width 0.1) (type solid)) (fill no) (layer \"F.Fab\"))" );
    else
        out.push_back( "\t(fp_rect (start " + n( -hx ) + " " + n( -hy ) + ") (end " + n( hx ) + " " + n( hy )
                       + ") (stroke (width 0.1) (type solid)) (fill no) (layer \"F.Fab\"))" );

    for( const std::string& e : b.extraFab )
        out.push_back( "\t" + e );

    double ts = std::max( 0.4, std::min( 1.0, std::min( bw, bh ) * 0.3 ) );
    out.push_back( "\t(fp_text user \"${REFERENCE}\" (at 0 0 0) (layer \"F.Fab\") (effects (font (size " + n( ts ) + " "
                   + n( ts ) + ") (thickness " + n( ts * 0.15 ) + "))))" );
    // silkscreen: the body edges that do not run under a pad (kept 0.2 mm off copper), and a pin 1 dot
    double sw = 0.12, gap = 0.2 + sw / 2, sx = hx + sw / 2, sy = hy + sw / 2;

    auto clearOf = [&]( double ax, double ay, double bx, double by )
    {
        bool horiz = std::fabs( ay - by ) < 1e-9;
        std::vector<std::pair<double, double>> segs = { { horiz ? std::min( ax, bx ) : std::min( ay, by ),
                                                          horiz ? std::max( ax, bx ) : std::max( ay, by ) } };

        for( const PAD& p : b.pads )
        {
            double px0 = p.x - p.w / 2 - gap, px1 = p.x + p.w / 2 + gap, py0 = p.y - p.h / 2 - gap,
                   py1 = p.y + p.h / 2 + gap;
            bool across = horiz ? ay > py0 && ay < py1 : ax > px0 && ax < px1;

            if( !across )
                continue;

            double c0 = horiz ? px0 : py0, c1 = horiz ? px1 : py1;
            std::vector<std::pair<double, double>> next;

            for( const auto& [s, e] : segs )
            {
                if( c1 <= s || c0 >= e )
                {
                    next.push_back( { s, e } );
                }
                else
                {
                    std::pair<double, double> a( s, std::min( e, c0 ) ), z( std::max( s, c1 ), e );

                    if( a.second - a.first > 0.1 )
                        next.push_back( a );

                    if( z.second - z.first > 0.1 )
                        next.push_back( z );
                }
            }

            segs = next;
        }

        return segs;
    };

    const double sides[4][4] = { { -sx, -sy, sx, -sy }, { -sx, sy, sx, sy }, { -sx, -sy, -sx, sy }, { sx, -sy, sx, sy } };

    for( const auto& sd : sides )
    {
        double ax = sd[0], ay = sd[1], bx = sd[2], by = sd[3];
        bool   horiz = ay == by;

        for( const auto& [s, e] : clearOf( ax, ay, bx, by ) )
            out.push_back( "\t" + ( horiz ? line( s, ay, e, ay, "F.SilkS", sw ) : line( ax, s, ax, e, "F.SilkS", sw ) ) );
    }

    if( b.pin1 && !b.pads.empty() )
    {
        const PAD& p1 = b.pads[0];
        double     dx = p1.x < 0 ? -1 : 1;
        double     dot[2];

        if( std::fabs( p1.x ) >= std::fabs( p1.y ) )
        {
            dot[0] = p1.x + dx * ( p1.w / 2 + gap + 0.15 );
            dot[1] = p1.y;
        }
        else
        {
            dot[0] = p1.x;
            dot[1] = p1.y - ( p1.h / 2 + gap + 0.15 );
        }

        out.push_back( "\t(fp_circle (center " + n( dot[0] ) + " " + n( dot[1] ) + ") (end " + n( dot[0] + 0.1 ) + " "
                       + n( dot[1] ) + ") (stroke (width 0.2) (type solid)) (fill yes) (layer \"F.SilkS\"))" );
    }

    out.push_back( "\t(fp_rect (start " + n( cx0 ) + " " + n( cy0 ) + ") (end " + n( cx1 ) + " " + n( cy1 )
                   + ") (stroke (width 0.05) (type solid)) (fill no) (layer \"F.CrtYd\"))" );

    for( const PAD& p : b.pads )
    {
        std::string shape = p.shape.empty() ? "roundrect" : p.shape;

        if( p.drill > 0 )
        {
            out.push_back( "\t(pad " + q( p.name ) + " thru_hole " + shape + " (at " + n( p.x ) + " " + n( p.y )
                           + ") (size " + n( p.w ) + " " + n( p.h ) + ") (drill " + n( p.drill )
                           + ") (layers \"*.Cu\" \"*.Mask\"))" );
            continue;
        }

        std::string layers = !p.layers.empty() ? p.layers
                                               : ( !p.paste ? "\"F.Cu\" \"F.Mask\"" : "\"F.Cu\" \"F.Mask\" \"F.Paste\"" );
        std::string rr = shape == "roundrect"
                                 ? " (roundrect_rratio " + n( std::min( 0.25, 0.1 / std::max( 1e-6, std::min( p.w, p.h ) ) ) ) + ")"
                                 : std::string();
        out.push_back( "\t(pad " + q( p.name ) + " smd " + shape + " (at " + n( p.x ) + " " + n( p.y ) + ") (size "
                       + n( p.w ) + " " + n( p.h ) + ") (layers " + layers + ")" + rr + ")" );
    }

    out.push_back( ")" );
    std::string text;

    for( size_t i = 0; i < out.size(); i++ )
        text += out[i] + "\n";

    return text;
}

// ---------------------------------------------------------------- the families

typedef std::map<std::string, std::string> VALUES;

/// Number(String(v ?? "").trim()), with the default when it is not a finite number.
double num( const VALUES& v, const std::string& k, double d = 0 )
{
    auto        it = v.find( k );
    std::string t = it == v.end() ? std::string() : it->second;
    size_t      a = 0, b = t.size();

    while( a < b && isspace( (unsigned char) t[a] ) )
        a++;

    while( b > a && isspace( (unsigned char) t[b - 1] ) )
        b--;

    t = t.substr( a, b - a );

    if( t.empty() )
        return 0;   // Number("") is 0

    char*  end = nullptr;
    double x = strtod( t.c_str(), &end );

    if( end != t.c_str() + t.size() || !std::isfinite( x ) )
        return d;

    // strtod reads hex and "inf"; Number() reads hex as well, "inf" not: close enough for typed dimensions
    return x;
}

std::string str( const VALUES& v, const std::string& k )
{
    auto it = v.find( k );
    return it == v.end() ? std::string() : it->second;
}

LEVEL level( const std::string& v )
{
    return v == "M (most)" ? LM : v == "L (least)" ? LL : LN;
}

const char* LEVEL_NAME[3] = { "M", "N", "L" };
const char* LEVELS = "N (nominal),M (most),L (least)";

GOALS goalsFor( const GOALS& base, const VALUES& v )
{
    auto o = [&]( const std::string& k, double d )
    {
        auto        it = v.find( k );
        std::string t = it == v.end() ? std::string() : it->second;
        size_t      a = 0, b = t.size();

        while( a < b && isspace( (unsigned char) t[a] ) )
            a++;

        while( b > a && isspace( (unsigned char) t[b - 1] ) )
            b--;

        t = t.substr( a, b - a );

        if( t.empty() )
            return d;

        char*  end = nullptr;
        double x = strtod( t.c_str(), &end );
        return end == t.c_str() + t.size() && std::isfinite( x ) ? x : d;
    };

    return { o( "Toe", base.toe ), o( "Heel", base.heel ), o( "Side", base.side ), o( "Courtyard excess", base.court ) };
}

std::string code( double v )
{
    return JsNum( jsRound( v * 100 ) );
}

std::string hgt( double v )
{
    return JsNum( jsRound( v * 100 ) );
}

std::string lowerStr( std::string s )
{
    for( char& c : s )
        c = (char) tolower( (unsigned char) c );

    return s;
}

IPC_PAGE filletPage()
{
    return { "Fillet goals",
             { { "Toe", "", "string", "mm; empty for the density level's goal" },
               { "Heel", "", "string", "mm; empty for the density level's goal" },
               { "Side", "", "string", "mm; empty for the density level's goal" },
               { "Courtyard excess", "", "string", "mm; empty for the density level's" } } };
}

/// The pad name of periphery pin i (1-based), from the datasheet's names when given.
std::string padName( const IPC_EXTRA* x, size_t i )
{
    if( x && i >= 1 && i <= x->padNames.size() && !x->padNames[i - 1].empty() )
        return x->padNames[i - 1];

    return std::to_string( i );
}

IPC_BUILT finish( BUILT& b, double court, const std::string& messages, const IPC_EXTRA* x )
{
    if( x && !x->name.empty() )
        b.name = x->name;

    if( x && !x->description.empty() )
        b.descr = x->description + ". " + b.descr;

    IPC_BUILT out;
    out.footprint = footprintText( b, court );
    out.messages = messages;
    out.name = b.name;
    return out;
}

IPC_BUILT fail( const std::string& aWhy )
{
    IPC_BUILT out;
    out.messages = aWhy;
    return out;
}

// ---- chip

IPC_BUILT buildChip( const VALUES& v, const IPC_EXTRA* x )
{
    double L0 = num( v, "Body length min" ), L1 = num( v, "Body length max" ), W0 = num( v, "Body width min" ),
           W1 = num( v, "Body width max" );
    double T0 = num( v, "Terminal length min" ), T1 = num( v, "Terminal length max" ), H = num( v, "Height max" );
    LEVEL  lv = level( str( v, "Density level" ) );

    if( !( L1 >= L0 && L0 > 0 && W1 >= W0 && W0 > 0 && T1 >= T0 && T0 > 0 && 2 * T1 < L1 ) )
        return fail( "Check the dimensions: every max must be at least its min, and the terminals must be shorter than half the body." );

    GOALS       goals = goalsFor( ( L0 < 1.5 ? CHIP_SMALL : CHIP )[lv], v );
    LAND        lp = landPattern( L0, L1, T0, T1, W0, W1, goals );
    std::string pre = str( v, "Prefix" ).empty() ? "RESC" : str( v, "Prefix" );
    std::string name = pre + code( ( L0 + L1 ) / 2 ) + "X" + code( ( W0 + W1 ) / 2 ) + "X" + hgt( H ) + LEVEL_NAME[lv];
    BUILT       b;
    b.name = name;
    b.descr = "IPC-7351B " + pre + " chip, body " + JsNum( r3( ( L0 + L1 ) / 2 ) ) + " x " + JsNum( r3( ( W0 + W1 ) / 2 ) )
              + " mm, density level " + LEVEL_NAME[lv] + "; Z " + JsNum( lp.Z ) + " G " + JsNum( lp.G ) + " X "
              + JsNum( lp.X );
    b.tags = lowerStr( pre ) + " chip ipc-7351";
    b.pads = { { padName( x, 1 ), -lp.centre, 0, lp.padLen, lp.X }, { padName( x, 2 ), lp.centre, 0, lp.padLen, lp.X } };
    b.bodyW = ( L0 + L1 ) / 2;
    b.bodyH = ( W0 + W1 ) / 2;
    b.pin1 = pre == "DIOC" || pre == "LEDC";
    b.smd = true;
    b.height = H;
    return finish( b, goals.court,
                   "Z " + JsNum( lp.Z ) + " mm, G " + JsNum( lp.G ) + " mm, X " + JsNum( lp.X ) + " mm: pads "
                           + JsNum( lp.padLen ) + " x " + JsNum( lp.X ) + " mm at ±" + JsNum( lp.centre ) + " mm",
                   x );
}

// ---- gull wing

IPC_BUILT buildGull( const VALUES& v, const IPC_EXTRA* x )
{
    int    rows = str( v, "Rows" ) == "4" ? 4 : 2;
    int    pins = (int) jsRound( num( v, "Pins" ) );
    double e = num( v, "Pitch" );
    double L0 = num( v, "Lead span min" ), L1 = num( v, "Lead span max" ), T0 = num( v, "Lead length min" ),
           T1 = num( v, "Lead length max" ), W0 = num( v, "Lead width min" ), W1 = num( v, "Lead width max" );
    double D = num( v, "Body length" ), E1 = num( v, "Body width" ), H = num( v, "Height max" );
    LEVEL  lv = level( str( v, "Density level" ) );

    if( !( pins >= rows && pins % rows == 0 && e > 0 && L1 >= L0 && T1 >= T0 && W1 >= W0 && W0 > 0 && 2 * T1 < L1 ) )
        return fail( "Pins must be a multiple of " + std::to_string( rows ) + "; check that every max is at least its min." );

    GOALS  goals = goalsFor( ( e <= 0.625 ? GULL_FINE : GULL )[lv], v );
    LAND   lp = landPattern( L0, L1, T0, T1, W0, W1, goals );
    double X = lp.X;

    if( e - X < 0.2 )
        X = r3( down( e - 0.2, 0.01 ) );   // keep a 0.2 mm gap between pads (solder mask web)

    int              per = pins / rows;
    std::vector<PAD> pads;
    auto             off = [&]( int i ) { return ( i - ( per - 1 ) / 2.0 ) * e; };

    // pin 1 at the top left, counter-clockwise as seen from the top
    for( int i = 0; i < per; i++ )
        pads.push_back( { padName( x, pads.size() + 1 ), -lp.centre, off( i ), lp.padLen, X } );

    if( rows == 4 )
        for( int i = 0; i < per; i++ )
            pads.push_back( { padName( x, pads.size() + 1 ), off( i ), lp.centre, X, lp.padLen } );

    for( int i = 0; i < per; i++ )
        pads.push_back( { padName( x, pads.size() + 1 ), lp.centre, -off( i ), lp.padLen, X } );

    if( rows == 4 )
        for( int i = 0; i < per; i++ )
            pads.push_back( { padName( x, pads.size() + 1 ), -off( i ), -lp.centre, X, lp.padLen } );

    std::string fam = rows == 4 ? "QFP" : e >= 1.27 ? "SOIC" : "SOP";
    std::string name = rows == 4 ? "QFP" + code( e ) + "P" + code( ( L0 + L1 ) / 2 ) + "X" + code( ( L0 + L1 ) / 2 ) + "X"
                                           + hgt( H ) + "-" + std::to_string( pins ) + LEVEL_NAME[lv]
                                 : fam + code( e ) + "P" + code( ( L0 + L1 ) / 2 ) + "X" + hgt( H ) + "-"
                                           + std::to_string( pins ) + LEVEL_NAME[lv];

    // a datasheet's exposed pad under a gull-wing body (HTSSOP, HTQFP)
    double epW = num( v, "Exposed pad length", 0 ), epH = num( v, "Exposed pad width", 0 );

    if( x && epW > 0 && epH > 0 )
        pads.push_back( { x->epName.empty() ? std::to_string( pins + 1 ) : x->epName, 0, 0,
                          rows == 4 ? epW : epH, rows == 4 ? epH : epW, "rect" } );

    BUILT b;
    b.name = name;
    b.descr = "IPC-7351B " + fam + ", " + std::to_string( pins ) + " pins, pitch " + JsNum( e ) + " mm, density level "
              + LEVEL_NAME[lv] + "; Z " + JsNum( lp.Z ) + " G " + JsNum( lp.G ) + " X " + JsNum( X );
    b.tags = lowerStr( fam ) + " ipc-7351";
    b.pads = pads;
    b.bodyW = rows == 4 ? D : E1;
    b.bodyH = D;
    b.pin1 = true;
    b.smd = true;
    b.height = H;
    return finish( b, goals.court,
                   "Z " + JsNum( lp.Z ) + " mm, G " + JsNum( lp.G ) + " mm, X " + JsNum( X ) + " mm: pads "
                           + JsNum( lp.padLen ) + " x " + JsNum( X ) + " mm on rows ±" + JsNum( lp.centre ) + " mm",
                   x );
}

// ---- no lead

IPC_BUILT buildNoLead( const VALUES& v, const IPC_EXTRA* x )
{
    int    rows = str( v, "Rows" ) == "2" ? 2 : 4;
    int    pins = (int) jsRound( num( v, "Pins" ) );
    double e = num( v, "Pitch" );
    double B0 = num( v, "Body size min" ), B1 = num( v, "Body size max" ), T0 = num( v, "Terminal length min" ),
           T1 = num( v, "Terminal length max" ), W0 = num( v, "Terminal width min" ), W1 = num( v, "Terminal width max" );
    double EP = num( v, "Exposed pad" ), H = num( v, "Height max" );
    int    paste = (int) jsRound( num( v, "Exposed pad paste", 4 ) );
    LEVEL  lv = level( str( v, "Density level" ) );
    // the datasheet's own: a body that is not square, an exposed pad that is not, fewer pins on the short sides
    double B0y = num( v, "Body width min", 0 ), B1y = num( v, "Body width max", 0 );
    double EPy = num( v, "Exposed pad width", 0 );
    int    perX = x ? x->pinsX : 0, perY = x ? x->pinsY : 0;
    bool   uneven = rows == 4 && perX > 0 && perY > 0 && ( perX != perY || B0y > 0 );
    bool   oblong = B0y > 0 && B1y >= B0y && ( std::fabs( B0y - B0 ) > 1e-9 || std::fabs( B1y - B1 ) > 1e-9 );

    if( uneven || oblong )
    {
        if( rows == 4 && !( perX > 0 && perY > 0 ) )
        {
            perX = perY = pins / 4;
        }

        if( !( e > 0 && B1 >= B0 && T1 >= T0 && W1 >= W0 && W0 > 0 && ( rows == 2 || 2 * ( perX + perY ) == pins )
               && ( rows == 4 || pins % 2 == 0 ) ) )
            return fail( "The pins on the four sides must add up to the pin count; check that every max is at least its min." );
    }
    else if( !( pins >= rows && pins % rows == 0 && e > 0 && B1 >= B0 && T1 >= T0 && W1 >= W0 && W0 > 0 ) )
    {
        return fail( "Pins must be a multiple of " + std::to_string( rows ) + "; check that every max is at least its min." );
    }

    GOALS  goals = goalsFor( NO_LEAD[lv], v );
    LAND   lp = landPattern( B0, B1, T0, T1, W0, W1, goals );
    double X = lp.X;

    if( e - X < 0.2 )
        X = r3( down( e - 0.2, 0.01 ) );

    std::vector<PAD> pads;
    double           bnx = ( B0 + B1 ) / 2, bny = bnx;
    LAND             lpY = lp;   // the pads across the other body size

    if( uneven || oblong )
    {
        double Y0 = B0y > 0 ? B0y : B0, Y1 = B1y > 0 ? B1y : B1;
        bny = ( Y0 + Y1 ) / 2;
        // rows of the left and right sides stand across the body's width (X), top and bottom across its length (Y)
        lpY = landPattern( Y0, Y1, T0, T1, W0, W1, goals );
        int nl = rows == 4 ? perY : pins / 2, nt = rows == 4 ? perX : 0;
        auto offL = [&]( int i ) { return ( i - ( nl - 1 ) / 2.0 ) * e; };
        auto offT = [&]( int i ) { return ( i - ( nt - 1 ) / 2.0 ) * e; };

        for( int i = 0; i < nl; i++ )
            pads.push_back( { padName( x, pads.size() + 1 ), -lp.centre, offL( i ), lp.padLen, X } );

        for( int i = 0; i < nt; i++ )
            pads.push_back( { padName( x, pads.size() + 1 ), offT( i ), lpY.centre, X, lpY.padLen } );

        for( int i = 0; i < nl; i++ )
            pads.push_back( { padName( x, pads.size() + 1 ), lp.centre, -offL( i ), lp.padLen, X } );

        for( int i = 0; i < nt; i++ )
            pads.push_back( { padName( x, pads.size() + 1 ), -offT( i ), -lpY.centre, X, lpY.padLen } );
    }
    else
    {
        int  per = pins / rows;
        auto off = [&]( int i ) { return ( i - ( per - 1 ) / 2.0 ) * e; };

        for( int i = 0; i < per; i++ )
            pads.push_back( { padName( x, pads.size() + 1 ), -lp.centre, off( i ), lp.padLen, X } );

        if( rows == 4 )
            for( int i = 0; i < per; i++ )
                pads.push_back( { padName( x, pads.size() + 1 ), off( i ), lp.centre, X, lp.padLen } );

        for( int i = 0; i < per; i++ )
            pads.push_back( { padName( x, pads.size() + 1 ), lp.centre, -off( i ), lp.padLen, X } );

        if( rows == 4 )
            for( int i = 0; i < per; i++ )
                pads.push_back( { padName( x, pads.size() + 1 ), -off( i ), -lp.centre, X, lp.padLen } );
    }

    std::vector<std::string> extraNames;

    if( EP > 0 )
    {
        std::string ep = x && !x->epName.empty() ? x->epName : std::to_string( pins + 1 );
        double      epx = EP, epy = EPy > 0 ? EPy : EP;
        PAD         epad{ ep, 0, 0, epx, epy, "rect" };
        epad.paste = paste == 1;
        pads.push_back( epad );

        if( paste > 1 )
        {
            int k = (int) jsRound( std::sqrt( (double) paste ) );

            if( EPy > 0 && std::fabs( EPy - EP ) > 1e-9 )
            {
                double cellX = epx / k, cellY = epy / k;
                double sideX = r3( cellX * std::sqrt( 0.5 ) ), sideY = r3( cellY * std::sqrt( 0.5 ) );

                for( int i = 0; i < k; i++ )
                    for( int j = 0; j < k; j++ )
                    {
                        PAD pp{ "", -epx / 2 + cellX * ( i + 0.5 ), -epy / 2 + cellY * ( j + 0.5 ), sideX, sideY };
                        pp.layers = "\"F.Paste\"";
                        pads.push_back( pp );
                    }
            }
            else
            {
                double cell = EP / k;
                double side = r3( cell * std::sqrt( 0.5 ) );

                for( int i = 0; i < k; i++ )
                    for( int j = 0; j < k; j++ )
                    {
                        PAD pp{ "", -EP / 2 + cell * ( i + 0.5 ), -EP / 2 + cell * ( j + 0.5 ), side, side };
                        pp.layers = "\"F.Paste\"";
                        pads.push_back( pp );
                    }
            }
        }

        extraNames.push_back( "exposed pad " + JsNum( EP ) + " mm" );
    }

    std::string fam = rows == 4 ? "QFN" : "SON";
    std::string bn = code( bnx );
    std::string name = fam + code( e ) + "P" + bn + "X" + ( uneven || oblong ? code( bny ) : bn ) + "X" + hgt( H ) + "-"
                       + std::to_string( pins + ( EP > 0 ? 1 : 0 ) ) + LEVEL_NAME[lv];
    std::string extra;

    for( size_t i = 0; i < extraNames.size(); i++ )
        extra += ( i ? ", " : "" ) + extraNames[i];

    BUILT b;
    b.name = name;
    b.descr = "IPC-7351B " + fam + ", " + std::to_string( pins ) + " pins, pitch " + JsNum( e ) + " mm"
              + ( EP > 0 ? ", " + extra : std::string() ) + ", density level " + LEVEL_NAME[lv] + "; Z " + JsNum( lp.Z )
              + " G " + JsNum( lp.G ) + " X " + JsNum( X );
    b.tags = lowerStr( fam ) + " dfn qfn ipc-7351";
    b.pads = pads;
    b.bodyW = bnx;
    b.bodyH = bny;
    b.pin1 = true;
    b.smd = true;
    b.height = H;
    std::string warn = EP > 0 && EP / 2 > lp.G / 2 - 0.2
                               ? ". The exposed pad comes within 0.2 mm of the terminal pads: make it smaller"
                               : "";
    return finish( b, goals.court, "Z " + JsNum( lp.Z ) + " mm, G " + JsNum( lp.G ) + " mm, X " + JsNum( X ) + " mm" + warn,
                   x );
}

// ---- BGA

const std::string BGA_ROWS = "ABCDEFGHJKLMNPRTUVWY";

std::string bgaRow( int i )
{
    int L = (int) BGA_ROWS.size();
    return i < L ? std::string( 1, BGA_ROWS[i] ) : std::string( 1, BGA_ROWS[i / L - 1] ) + BGA_ROWS[i % L];
}

/// A ball name split into its row index and column number; false when it is not one.
bool parseBall( const std::string& aName, int& aRow, int& aCol )
{
    size_t l = 0;

    while( l < aName.size() && isupper( (unsigned char) aName[l] ) )
        l++;

    if( l < 1 || l > 2 || l >= aName.size() )
        return false;

    for( size_t i = l; i < aName.size(); i++ )
        if( !isdigit( (unsigned char) aName[i] ) )
            return false;

    std::string rows = aName.substr( 0, l );

    for( int r = 0; r < 400; r++ )
        if( bgaRow( r ) == rows )
        {
            aRow = r;
            aCol = atoi( aName.c_str() + l );
            return aCol >= 1;
        }

    return false;
}

IPC_BUILT buildBga( const VALUES& v, const IPC_EXTRA* x )
{
    int    cols = (int) jsRound( num( v, "Columns" ) ), rows = (int) jsRound( num( v, "Rows" ) );
    double e = num( v, "Pitch" ), ball = num( v, "Ball diameter" );
    double D = num( v, "Body length" ), E = num( v, "Body width" ), H = num( v, "Height max" );
    LEVEL  lv = level( str( v, "Density level" ) );

    if( !( cols > 0 && rows > 0 && e > 0 && ball > 0 && ball < e ) )
        return fail( "The ball must be smaller than the pitch." );

    // IPC-7351B reduces the land below the ball for collapsing balls: 25 % for balls of 0.55 mm and up, 20 % down to
    // 0.4 mm, 15 % below (Table 14-3)
    double red = ball >= 0.55 ? 0.25 : ball >= 0.4 ? 0.2 : 0.15;
    double land = r3( up( ball * ( 1 - red ), 0.01 ) );
    std::vector<PAD> pads;
    // the datasheet's balls: only those there are (a depopulated array), in its order
    std::vector<std::pair<int, int>> balls;

    if( x && !x->padNames.empty() )
    {
        for( const std::string& nm : x->padNames )
        {
            int r, c;

            if( parseBall( nm, r, c ) && r < rows && c <= cols )
                balls.push_back( { r, c - 1 } );
        }
    }

    if( !balls.empty() )
    {
        // pin 1 (A1) first: the pin 1 mark goes beside it
        std::stable_sort( balls.begin(), balls.end() );

        for( const auto& [r, c] : balls )
            pads.push_back( { bgaRow( r ) + std::to_string( c + 1 ), ( c - ( cols - 1 ) / 2.0 ) * e,
                              ( r - ( rows - 1 ) / 2.0 ) * e, land, land, "circle" } );
    }
    else
    {
        for( int r = 0; r < rows; r++ )
            for( int c = 0; c < cols; c++ )
                pads.push_back( { bgaRow( r ) + std::to_string( c + 1 ), ( c - ( cols - 1 ) / 2.0 ) * e,
                                  ( r - ( rows - 1 ) / 2.0 ) * e, land, land, "circle" } );
    }

    std::string name = "BGA" + std::to_string( balls.empty() ? cols * rows : (int) balls.size() ) + "C" + code( e ) + "P"
                       + std::to_string( cols ) + "X" + std::to_string( rows ) + "_" + code( D ) + "X" + code( E ) + "X"
                       + hgt( H ) + LEVEL_NAME[lv];
    BUILT b;
    b.name = name;
    b.descr = "IPC-7351B BGA " + std::to_string( cols ) + " x " + std::to_string( rows ) + ", pitch " + JsNum( e )
              + " mm, ball " + JsNum( ball ) + " mm, land " + JsNum( land ) + " mm (non-solder-mask-defined)";
    b.tags = "bga ipc-7351";
    b.pads = pads;
    b.bodyW = D;
    b.bodyH = E;
    b.pin1 = true;
    b.smd = true;
    b.height = H;
    return finish( b, goalsFor( GULL[lv], v ).court,
                   "Lands " + JsNum( land ) + " mm (ball " + JsNum( ball ) + " mm less "
                           + JsNum( jsRound( red * 100 ) ) + " %)",
                   x );
}

// ---- SOT-23 / SC-70: gull wing, two rows, the pins of a row not always as many as the other's

IPC_BUILT buildSot( const VALUES& v, const IPC_EXTRA* x )
{
    int    pins = (int) jsRound( num( v, "Pins" ) );
    double e = num( v, "Pitch" );
    double L0 = num( v, "Lead span min" ), L1 = num( v, "Lead span max" ), T0 = num( v, "Lead length min" ),
           T1 = num( v, "Lead length max" ), W0 = num( v, "Lead width min" ), W1 = num( v, "Lead width max" );
    double D = num( v, "Body length" ), E1 = num( v, "Body width" ), H = num( v, "Height max" );
    LEVEL  lv = level( str( v, "Density level" ) );

    if( !( ( pins == 3 || pins == 4 || pins == 5 || pins == 6 || pins == 8 ) && e > 0 && L1 >= L0 && T1 >= T0
           && W1 >= W0 && W0 > 0 && 2 * T1 < L1 ) )
        return fail( "A SOT package has 3, 4, 5, 6 or 8 pins; check that every max is at least its min." );

    GOALS  goals = goalsFor( ( e <= 0.625 ? GULL_FINE : GULL )[lv], v );
    LAND   lp = landPattern( L0, L1, T0, T1, W0, W1, goals );
    double X = lp.X;

    if( e - X < 0.2 )
        X = r3( down( e - 0.2, 0.01 ) );

    // the pin positions as JEDEC draws them: left column top to bottom, then the right column bottom to top; a
    // missing position (SOT-23-3's right side, SOT-23-5's right middle) has no pad
    std::vector<std::pair<int, int>> where;   // (side -1 left / +1 right, slot 0..k-1 from the top)

    switch( pins )
    {
    case 3: where = { { -1, 0 }, { -1, 2 }, { 1, 1 } }; break;           // pitch is e between 1 and 2: slots of e
    case 4: where = { { -1, 0 }, { -1, 2 }, { 1, 2 }, { 1, 0 } }; break;
    case 5: where = { { -1, 0 }, { -1, 1 }, { -1, 2 }, { 1, 2 }, { 1, 0 } }; break;
    case 6: where = { { -1, 0 }, { -1, 1 }, { -1, 2 }, { 1, 2 }, { 1, 1 }, { 1, 0 } }; break;
    default: where = { { -1, 0 }, { -1, 1 }, { -1, 2 }, { -1, 3 }, { 1, 3 }, { 1, 2 }, { 1, 1 }, { 1, 0 } };
    }

    int              slots = pins == 8 ? 4 : 3;
    // SOT-23-3 and -4 give the pitch between their outer pins halved (0.95 mm for 1.9 mm): e is the slot pitch
    std::vector<PAD> pads;

    for( size_t i = 0; i < where.size(); i++ )
    {
        double y = ( where[i].second - ( slots - 1 ) / 2.0 ) * e;
        pads.push_back( { padName( x, i + 1 ), where[i].first * lp.centre, y, lp.padLen, X } );
    }

    std::string name = "SOT" + code( e ) + "P" + code( ( L0 + L1 ) / 2 ) + "X" + hgt( H ) + "-" + std::to_string( pins )
                       + LEVEL_NAME[lv];
    BUILT b;
    b.name = name;
    b.descr = "IPC-7351B SOT, " + std::to_string( pins ) + " pins, pitch " + JsNum( e ) + " mm, density level "
              + LEVEL_NAME[lv] + "; Z " + JsNum( lp.Z ) + " G " + JsNum( lp.G ) + " X " + JsNum( X );
    b.tags = "sot sc-70 ipc-7351";
    b.pads = pads;
    b.bodyW = E1;
    b.bodyH = D;
    b.pin1 = true;
    b.smd = true;
    b.height = H;
    return finish( b, goals.court,
                   "Z " + JsNum( lp.Z ) + " mm, G " + JsNum( lp.G ) + " mm, X " + JsNum( X ) + " mm: pads "
                           + JsNum( lp.padLen ) + " x " + JsNum( X ) + " mm on rows ±" + JsNum( lp.centre ) + " mm",
                   x );
}

// ---- DIP: through hole, two rows

IPC_BUILT buildDip( const VALUES& v, const IPC_EXTRA* x )
{
    int    pins = (int) jsRound( num( v, "Pins" ) );
    double e = num( v, "Pitch" ), span = num( v, "Row spacing" ), lead = num( v, "Lead width max" );
    double D = num( v, "Body length" ), E1 = num( v, "Body width" ), H = num( v, "Height max" );
    LEVEL  lv = level( str( v, "Density level" ) );

    if( !( pins >= 2 && pins % 2 == 0 && e > 0 && span > e && lead > 0 && lead < e ) )
        return fail( "Pins must be even, the row spacing more than the pitch and the lead narrower than the pitch." );

    // IPC-2222: the hole the lead's diagonal plus 0.2 mm (level B; 0.25 M, 0.15 L), the land the hole plus twice
    // the annular ring (0.35 / 0.25 / 0.2), at least 1.6 mm and 0.3 mm less than the pitch
    const double extra[3] = { 0.25, 0.2, 0.15 };
    const double ring[3] = { 0.35, 0.25, 0.2 };
    // the lead is square-ish: its diagonal, from the max width and an equal thickness when none is given
    double t = num( v, "Lead thickness max", 0 );
    double diag = std::sqrt( lead * lead + ( t > 0 ? t * t : lead * lead * 0.36 ) );
    double drill = r3( up( diag + extra[lv], 0.05 ) );
    double padD = r3( std::min( e - 0.3, std::max( 1.6, up( drill + 2 * ring[lv], 0.05 ) ) ) );
    int    per = pins / 2;
    std::vector<PAD> pads;
    auto   off = [&]( int i ) { return ( i - ( per - 1 ) / 2.0 ) * e; };

    for( int i = 0; i < per; i++ )
    {
        PAD p{ padName( x, pads.size() + 1 ), -span / 2, off( i ), padD, padD, i == 0 ? "rect" : "circle" };
        p.drill = drill;
        pads.push_back( p );
    }

    for( int i = 0; i < per; i++ )
    {
        PAD p{ padName( x, pads.size() + 1 ), span / 2, -off( i ), padD, padD, "circle" };
        p.drill = drill;
        pads.push_back( p );
    }

    std::string name = "DIP" + code( e ) + "P" + code( span ) + "X" + hgt( H ) + "-" + std::to_string( pins )
                       + LEVEL_NAME[lv];
    BUILT b;
    b.name = name;
    b.descr = "Dual in-line, " + std::to_string( pins ) + " pins, pitch " + JsNum( e ) + " mm, rows "
              + JsNum( span ) + " mm apart; drill " + JsNum( drill ) + " mm, pad " + JsNum( padD ) + " mm";
    b.tags = "dip tht";
    b.pads = pads;
    b.bodyW = E1 > 0 ? E1 : span - 1.2;
    b.bodyH = D > 0 ? D : per * e;
    b.pin1 = true;
    b.smd = false;
    b.height = H;
    return finish( b, GULL[lv].court,
                   "Drill " + JsNum( drill ) + " mm, pads " + JsNum( padD ) + " mm on rows ±" + JsNum( r3( span / 2 ) )
                           + " mm",
                   x );
}

struct ENTRY
{
    IPC_WIZARD                                                       w;
    std::function<IPC_BUILT( const VALUES&, const IPC_EXTRA* )> build;
};

const std::vector<ENTRY>& entries()
{
    static const std::vector<ENTRY> list = []()
    {
        std::vector<ENTRY> l;
        l.push_back( { { "ipc_chip", "IPC-7351B Chip (R, C, L)",
                         "Two-terminal chip resistor, capacitor or inductor from its body and terminal dimensions",
                         { { "Package",
                             { { "Prefix", "RESC", "RESC,CAPC,INDC,DIOC,LEDC",
                                 "IPC name prefix: RESC resistor, CAPC capacitor, INDC inductor" },
                               { "Body length min", "1.5", "mm", "L, terminal end to terminal end" },
                               { "Body length max", "1.7", "mm", "" },
                               { "Body width min", "0.7", "mm", "" },
                               { "Body width max", "0.9", "mm", "" },
                               { "Terminal length min", "0.15", "mm", "" },
                               { "Terminal length max", "0.45", "mm", "" },
                               { "Height max", "0.55", "mm", "" },
                               { "Density level", "N (nominal)", LEVELS, "" } } },
                           filletPage() } },
                       buildChip } );
        l.push_back( { { "ipc_gullwing", "IPC-7351B Gull Wing (SOIC, SOP, QFP)",
                         "Dual-row (SOIC, SOP, TSSOP, SSOP) or quad (QFP) gull-wing leads from the datasheet dimensions",
                         { { "Package",
                             { { "Rows", "2", "2,4", "2 for SOIC / SOP, 4 for QFP" },
                               { "Pins", "8", "integer", "all pins (a QFP's on four sides)" },
                               { "Pitch", "1.27", "mm", "e" },
                               { "Lead span min", "5.8", "mm", "L (E for SOIC), toe to toe" },
                               { "Lead span max", "6.2", "mm", "" },
                               { "Lead length min", "0.4", "mm", "T (L in most datasheets), the foot" },
                               { "Lead length max", "1.27", "mm", "" },
                               { "Lead width min", "0.31", "mm", "b" },
                               { "Lead width max", "0.51", "mm", "" },
                               { "Body length", "4.9", "mm", "D, along the rows" },
                               { "Body width", "3.9", "mm", "E1, across the rows" },
                               { "Height max", "1.75", "mm", "" },
                               { "Density level", "N (nominal)", LEVELS, "" } } },
                           filletPage() } },
                       buildGull } );
        l.push_back( { { "ipc_nolead", "IPC-7351B No-Lead (QFN, DFN, SON)",
                         "Flat no-lead packages with terminals on two (DFN, SON) or four (QFN) sides and an optional exposed pad",
                         { { "Package",
                             { { "Rows", "4", "2,4", "4 for QFN, 2 for DFN / SON" },
                               { "Pins", "16", "integer", "periphery pins, without the exposed pad" },
                               { "Pitch", "0.5", "mm", "" },
                               { "Body size min", "2.9", "mm",
                                 "D = E, edge to edge (the terminals end at the body edge)" },
                               { "Body size max", "3.1", "mm", "" },
                               { "Terminal length min", "0.3", "mm", "L" },
                               { "Terminal length max", "0.5", "mm", "" },
                               { "Terminal width min", "0.18", "mm", "b" },
                               { "Terminal width max", "0.3", "mm", "" },
                               { "Exposed pad", "1.7", "mm", "D2 = E2, 0 for none" },
                               { "Exposed pad paste", "4", "1,4,9",
                                 "paste openings on the exposed pad (about 50 % coverage when more than one)" },
                               { "Height max", "1.0", "mm", "" },
                               { "Density level", "N (nominal)", LEVELS, "" } } },
                           filletPage() } },
                       buildNoLead } );
        l.push_back( { { "ipc_bga", "IPC-7351B BGA", "Ball grid array: non-solder-mask-defined lands sized from the ball diameter",
                         { { "Package",
                             { { "Columns", "8", "integer", "" },
                               { "Rows", "8", "integer", "" },
                               { "Pitch", "0.8", "mm", "" },
                               { "Ball diameter", "0.4", "mm", "nominal" },
                               { "Body length", "7", "mm", "" },
                               { "Body width", "7", "mm", "" },
                               { "Height max", "1.2", "mm", "" },
                               { "Density level", "N (nominal)", LEVELS, "" } } },
                           filletPage() } },
                       buildBga } );
        l.push_back( { { "ipc_sot", "IPC-7351B SOT (SOT-23, SC-70)",
                         "Small-outline transistor packages with 3, 4, 5, 6 or 8 gull-wing leads, pins placed as JEDEC draws them",
                         { { "Package",
                             { { "Pins", "6", "3,4,5,6,8", "" },
                               { "Pitch", "0.95", "mm", "e, between neighbouring pins" },
                               { "Lead span min", "2.6", "mm", "E (H), toe to toe" },
                               { "Lead span max", "3.0", "mm", "" },
                               { "Lead length min", "0.3", "mm", "L, the foot" },
                               { "Lead length max", "0.6", "mm", "" },
                               { "Lead width min", "0.3", "mm", "b" },
                               { "Lead width max", "0.5", "mm", "" },
                               { "Body length", "2.9", "mm", "D, along the rows" },
                               { "Body width", "1.6", "mm", "E1, across the rows" },
                               { "Height max", "1.45", "mm", "" },
                               { "Density level", "N (nominal)", LEVELS, "" } } },
                           filletPage() } },
                       buildSot } );
        l.push_back( { { "ipc_dip", "Dual In-Line (DIP, through hole)",
                         "Two rows of through-hole leads: holes and lands from the lead size (IPC-2222)",
                         { { "Package",
                             { { "Pins", "8", "integer", "" },
                               { "Pitch", "2.54", "mm", "e" },
                               { "Row spacing", "7.62", "mm", "eA, lead row to lead row" },
                               { "Lead width max", "0.56", "mm", "b" },
                               { "Lead thickness max", "0.36", "mm", "c" },
                               { "Body length", "9.8", "mm", "D" },
                               { "Body width", "6.35", "mm", "E1" },
                               { "Height max", "5.33", "mm", "" },
                               { "Density level", "N (nominal)", LEVELS, "" } } } } },
                       buildDip } );
        return l;
    }();

    return list;
}

} // anonymous namespace


const std::vector<IPC_WIZARD>& IpcWizards()
{
    static const std::vector<IPC_WIZARD> list = []()
    {
        std::vector<IPC_WIZARD> l;

        for( const ENTRY& e : entries() )
            l.push_back( e.w );

        return l;
    }();

    return list;
}


IPC_BUILT IpcBuild( const std::string& aId, const std::map<std::string, std::string>& aValues, const IPC_EXTRA* aExtra )
{
    for( const ENTRY& e : entries() )
    {
        if( e.w.id != aId )
            continue;

        // the defaults under what was given
        VALUES v;

        for( const IPC_PAGE& pg : e.w.pages )
            for( const IPC_PARAM& p : pg.params )
                v[p.name] = p.value;

        for( const auto& [k, val] : aValues )
            v[k] = val;

        return e.build( v, aExtra );
    }

    return fail( "No wizard " + aId );
}


nlohmann::json IpcWizardJson( const nlohmann::json& aRequest )
{
    using json = nlohmann::json;
    std::string id = aRequest.value( "id", std::string() );
    const IPC_WIZARD* w = nullptr;
    const ENTRY*      entry = nullptr;

    for( const ENTRY& e : entries() )
        if( e.w.id == id )
        {
            w = &e.w;
            entry = &e;
        }

    if( !w )
    {
        json list = json::array();

        for( const IPC_WIZARD& x : IpcWizards() )
            list.push_back( { { "id", x.id }, { "name", x.name }, { "description", x.description } } );

        return { { "error", "no wizard \"" + id + "\"" }, { "wizards", list } };
    }

    // values: string[][] by page, as the wizard dialog sends them; or { name: value }
    json  given = aRequest.value( "values", json() );
    json  pages = json::array();
    VALUES flat;

    for( size_t i = 0; i < w->pages.size(); i++ )
    {
        json params = json::array();

        for( size_t j = 0; j < w->pages[i].params.size(); j++ )
        {
            const IPC_PARAM& p = w->pages[i].params[j];
            std::string      value = p.value;

            if( given.is_array() && i < given.size() && given[i].is_array() && j < given[i].size() )
                value = given[i][j].is_string() ? given[i][j].get<std::string>() : given[i][j].dump();
            else if( given.is_object() && given.contains( p.name ) )
                value = given[p.name].is_string() ? given[p.name].get<std::string>() : given[p.name].dump();

            params.push_back( { { "name", p.name }, { "value", value }, { "units", p.units }, { "hint", p.hint } } );
            flat[p.name] = value;
        }

        pages.push_back( { { "name", w->pages[i].name }, { "params", params } } );
    }

    IPC_BUILT built = entry->build( flat, nullptr );
    return { { "name", w->name },
             { "description", w->description },
             { "pages", pages },
             { "messages", built.messages },
             { "footprint", built.footprint.empty() ? json() : json( built.footprint ) } };
}

} // namespace DATASHEET
