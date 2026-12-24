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

#include <datasheet/datasheet_part.h>

#include <datasheet/ipc7351.h>
#include <datasheet/pdf_text.h>
#include <datasheet/datasheet_power.h>
#include <datasheet/symbol_builder.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <set>

using json = nlohmann::json;

namespace DATASHEET
{

namespace
{

std::string num( double v )
{
    if( !std::isfinite( v ) )
        return "";

    return JsNum( std::round( v * 10000 ) / 10000 );
}

/// "7", "4.4", "0.65": a size in a KiCad footprint name.
std::string short_( double v )
{
    char buf[32];
    snprintf( buf, sizeof( buf ), "%.3g", std::round( v * 100 ) / 100 );
    return buf;
}

const DIM* findDim( const PACKAGE_INFO& p, std::initializer_list<const char*> names )
{
    for( const char* n : names )
    {
        auto it = p.dims.find( n );

        if( it != p.dims.end() && it->second.has() )
            return &it->second;
    }

    return nullptr;
}

bool isEpPin( const PIN& p, int aPeriphery )
{
    std::string n = p.number, nm = p.name;
    std::transform( n.begin(), n.end(), n.begin(), ::toupper );
    std::transform( nm.begin(), nm.end(), nm.begin(), ::toupper );

    if( n == "EP" || n == "EPAD" || n == "PAD" || n == "TP" || n == "THERMAL" || n == "0" || n == "E-PAD" )
        return true;

    if( aPeriphery > 0 && n == std::to_string( aPeriphery + 1 ) )
        return true;

    return nm.find( "EXPOSED" ) != std::string::npos || nm == "EP" || nm == "EPAD" || nm == "PAD"
           || nm.find( "THERMAL" ) != std::string::npos || nm == "GND(EP)" || nm == "GND (EP)";
}

/// A family word with a dash before its number, as KiCad names footprints: "SOT23" -> "SOT-23".
std::string dashed( const std::string& w )
{
    size_t k = 0;

    while( k < w.size() && isalpha( (unsigned char) w[k] ) )
        k++;

    if( k > 0 && k < w.size() && isdigit( (unsigned char) w[k] ) )
        return w.substr( 0, k ) + "-" + w.substr( k );

    return w;
}

struct PROPOSAL
{
    std::string              wizard;
    std::vector<std::pair<std::string, std::string>> values;
    std::vector<std::string> estimated;
    std::vector<std::string> notes;
    IPC_EXTRA                extra;
    std::string              footprintName;

    void set( const std::string& k, double v, bool est )
    {
        values.push_back( { k, num( v ) } );

        if( est )
            estimated.push_back( k );
    }

    void setText( const std::string& k, const std::string& v ) { values.push_back( { k, v } ); }

    /// min and max of a dimension, or the estimate's when the datasheet gives none (a nominal alone keeps its value
    /// as both)
    void range( const std::string& kMin, const std::string& kMax, const DIM* d, double estLo, double estHi )
    {
        if( d && d->has() )
        {
            double lo = d->lo(), hi = d->hi();

            if( hi < lo )
                std::swap( lo, hi );

            set( kMin, lo, false );
            set( kMax, hi, false );
        }
        else
        {
            set( kMin, estLo, true );
            set( kMax, estHi, true );
        }
    }
};

/// The lead width of a gull wing package by pitch (JEDEC MS-026 / MO-153 typical), min and max.
std::pair<double, double> gullLead( double e )
{
    if( e >= 1.2 )
        return { 0.31, 0.51 };

    if( e >= 0.75 )
        return { 0.3, 0.45 };

    if( e >= 0.6 )
        return { 0.19, 0.3 };

    if( e >= 0.45 )
        return { 0.17, 0.27 };

    return { 0.13, 0.23 };
}

PROPOSAL propose( const PACKAGE_INFO& p, const PIN_SET* aPins )
{
    PROPOSAL    r;
    double      e = 0;
    const DIM*  de = findDim( p, { "e", "e1" } );
    const DIM*  dA = findDim( p, { "A" } );
    const DIM*  db = findDim( p, { "b", "B", "W" } );
    const DIM*  dL = findDim( p, { "L", "Lp" } );
    std::string word = p.familyWord.empty() ? std::string( FamilyName( p.family ) ) : p.familyWord;
    int         pins = p.pins;

    if( de && de->has() )
        e = de->mid();
    else if( p.pitch > 0 )
        e = p.pitch;

    // the periphery pins and the exposed pad of the pin list
    std::vector<std::string> padNames;
    std::string              ep;

    if( aPins )
    {
        int periphery = pins;

        for( const PIN& pin : aPins->pins )
        {
            if( p.family != FAMILY::BGA && isEpPin( pin, periphery ) && ep.empty() )
                ep = pin.number;
        }

        if( !pins )
            pins = (int) aPins->pins.size() - ( ep.empty() ? 0 : 1 );
    }

    auto height = [&]( double est )
    {
        if( dA && dA->has() )
            r.set( "Height max", dA->hi(), false );
        else
            r.set( "Height max", est, true );
    };

    auto level = [&]() { r.setText( "Density level", "N (nominal)" ); };

    switch( p.family )
    {
    case FAMILY::GULL2:
    case FAMILY::GULL4:
    {
        bool quad = p.family == FAMILY::GULL4;
        r.wizard = "ipc_gullwing";

        if( e <= 0 )
        {
            e = quad ? 0.5 : 1.27;
            r.notes.push_back( "pitch estimated" );
        }

        // the span toe to toe and the body
        const DIM *span = nullptr, *body = nullptr, *len = nullptr;

        if( quad )
        {
            if( findDim( p, { "HD" } ) )
            {
                span = findDim( p, { "HD" } );
                body = findDim( p, { "D" } );
            }
            else
            {
                span = findDim( p, { "D" } );
                body = findDim( p, { "D1" } );
            }

            len = body;
        }
        else
        {
            if( findDim( p, { "E1" } ) )
            {
                span = findDim( p, { "E" } );
                body = findDim( p, { "E1" } );
            }
            else if( findDim( p, { "HE", "H" } ) )
            {
                span = findDim( p, { "HE", "H" } );
                body = findDim( p, { "E" } );
            }

            len = findDim( p, { "D" } );
        }

        double bodyW = body ? body->mid() : quad ? std::max( p.bodyX, p.bodyY ) : std::min( p.bodyX, p.bodyY );
        double bodyL = len ? len->mid() : quad ? bodyW : std::max( p.bodyX, p.bodyY );

        if( !( bodyW > 0 ) )
            bodyW = quad ? std::max( 0.0, ( pins / 4 + 1 ) * e ) : ( e >= 1.2 ? 3.9 : 4.4 );

        if( !( bodyL > 0 ) )
            bodyL = quad ? bodyW : ( pins / 2 + 1 ) * e;

        double spanNom = bodyW + ( quad ? 2.0 : e >= 1.2 ? 2.1 : 2.0 );
        r.setText( "Rows", quad ? "4" : "2" );
        r.set( "Pins", pins, pins <= 0 );
        r.set( "Pitch", e, !de && p.pitch <= 0 );
        r.range( "Lead span min", "Lead span max", span, spanNom - 0.2, spanNom + 0.2 );
        r.range( "Lead length min", "Lead length max", dL, e >= 1.2 ? 0.4 : 0.45, e >= 1.2 ? 1.27 : 0.75 );
        auto [b0, b1] = gullLead( e );
        r.range( "Lead width min", "Lead width max", db, b0, b1 );
        r.set( "Body length", bodyL, !len && !( p.bodyX > 0 ) );
        r.set( "Body width", bodyW, !body && !( p.bodyX > 0 ) );
        height( quad ? 1.6 : e >= 1.2 ? 1.75 : 1.2 );
        level();

        const DIM* d2 = findDim( p, { "D2", "D3" } );
        const DIM* e2 = findDim( p, { "E2", "E3" } );

        // HTSSOP / HTQFP: an exposed pad (D3 of an LQFP is the lead row length, not a pad)
        bool thermal = word.find( 'H' ) == 0 || !ep.empty();

        if( thermal && d2 && !( quad && findDim( p, { "D3" } ) == d2 && ep.empty() ) )
        {
            r.set( "Exposed pad length", d2->mid(), false );
            r.set( "Exposed pad width", ( e2 ? e2 : d2 )->mid(), false );
        }

        r.footprintName = dashed( word ) + "-" + std::to_string( pins ) + ( ep.empty() || !d2 ? "" : "-1EP" ) + "_"
                          + short_( bodyW ) + "x" + short_( bodyL ) + "mm_P" + short_( e ) + "mm";
        break;
    }

    case FAMILY::NOLEAD2:
    case FAMILY::NOLEAD4:
    {
        bool quad = p.family == FAMILY::NOLEAD4;
        r.wizard = "ipc_nolead";

        if( e <= 0 )
        {
            e = 0.5;
            r.notes.push_back( "pitch estimated" );
        }

        // quad: D across the left and right rows, E across the top and bottom ones; dual: E across the rows
        const DIM* dx = quad ? findDim( p, { "D" } ) : findDim( p, { "E" } );
        const DIM* dy = quad ? findDim( p, { "E" } ) : findDim( p, { "D" } );
        double     bx = dx ? dx->mid() : quad ? p.bodyX : std::min( p.bodyX, p.bodyY );
        double     by = dy ? dy->mid() : quad ? ( p.bodyY > 0 ? p.bodyY : p.bodyX ) : std::max( p.bodyX, p.bodyY );

        if( !( bx > 0 ) )
            bx = quad ? ( pins / 4 + 1 ) * e + 0.5 : 3;

        if( !( by > 0 ) )
            by = bx;

        r.setText( "Rows", quad ? "4" : "2" );
        r.set( "Pins", pins, pins <= 0 );
        r.set( "Pitch", e, !de && p.pitch <= 0 );
        r.range( "Body size min", "Body size max", dx, bx - 0.1, bx + 0.1 );
        r.range( "Terminal length min", "Terminal length max", dL, 0.3, 0.5 );
        double bn = std::round( e * 0.5 * 100 ) / 100;
        r.range( "Terminal width min", "Terminal width max", db, bn - 0.05, bn + 0.05 );

        const DIM* d2 = quad ? findDim( p, { "D2" } ) : findDim( p, { "E2" } );
        const DIM* e2 = quad ? findDim( p, { "E2" } ) : findDim( p, { "D2" } );
        bool       lga = word == "LGA";
        double     epx = 0, epy = 0;

        if( d2 )
        {
            epx = d2->mid();
            epy = e2 ? e2->mid() : epx;
            r.set( "Exposed pad", epx, false );
        }
        else if( !ep.empty() && !lga )
        {
            epx = std::round( std::min( bx, by ) * 0.65 * 20 ) / 20;
            epy = epx;
            r.set( "Exposed pad", epx, true );
        }
        else
        {
            r.set( "Exposed pad", 0, false );
        }

        r.setText( "Exposed pad paste", epx > 2 ? "4" : "1" );
        height( lga ? 1.0 : 1.0 );
        level();

        bool oblong = std::fabs( by - bx ) > 1e-6;
        int  perX = 0, perY = 0;

        if( quad && ( pins % 4 != 0 || oblong ) )
        {
            perY = (int) std::lround( pins / 2.0 * by / ( bx + by ) );
            perX = pins / 2 - perY;
            r.extra.pinsX = perX;
            r.extra.pinsY = perY;
            r.notes.push_back( std::to_string( perY ) + " pins on the left and right sides, " + std::to_string( perX )
                               + " on the top and bottom" );
        }

        if( oblong )
            r.range( "Body width min", "Body width max", dy, by - 0.1, by + 0.1 );

        if( epy > 0 && std::fabs( epy - epx ) > 1e-6 )
            r.set( "Exposed pad width", epy, !e2 );

        std::string fpWord = dashed( word );
        r.footprintName = fpWord + "-" + std::to_string( pins ) + ( epx > 0 ? "-1EP" : "" ) + "_" + short_( bx ) + "x"
                          + short_( by ) + "mm_P" + short_( e ) + "mm"
                          + ( epx > 0 ? "_EP" + short_( epx ) + "x" + short_( epy > 0 ? epy : epx ) + "mm" : "" );
        break;
    }

    case FAMILY::SOT:
    {
        r.wizard = "ipc_sot";
        bool sc70 = word.find( "SC70" ) == 0 || word == "SOT323" || word == "SOT353" || word == "SOT363"
                    || word == "SC88";
        bool tiny = word == "SOT666" || word == "SOT563";

        if( e <= 0 )
            e = tiny ? 0.5 : sc70 ? 0.65 : 0.95;

        if( pins <= 0 )
            pins = 3;

        const DIM* span = findDim( p, { "HE", "H" } ) ? findDim( p, { "HE", "H" } ) : findDim( p, { "E" } );
        const DIM* body = findDim( p, { "HE", "H" } ) ? findDim( p, { "E" } ) : findDim( p, { "E1" } );
        const DIM* len = findDim( p, { "D" } );
        double     sn = tiny ? 1.6 : sc70 ? 2.1 : 2.8;
        r.set( "Pins", pins, false );
        r.set( "Pitch", e, !de && p.pitch <= 0 );
        r.range( "Lead span min", "Lead span max", span, sn - 0.1, sn + 0.1 );
        r.range( "Lead length min", "Lead length max", dL, tiny ? 0.1 : sc70 ? 0.26 : 0.3, tiny ? 0.3 : sc70 ? 0.46 : 0.6 );
        r.range( "Lead width min", "Lead width max", db, tiny ? 0.17 : sc70 ? 0.15 : 0.3, tiny ? 0.27 : sc70 ? 0.3 : 0.5 );
        r.set( "Body length", len ? len->mid() : tiny ? 1.6 : sc70 ? 2.0 : 2.9, !len );
        r.set( "Body width", body ? body->mid() : tiny ? 1.2 : sc70 ? 1.25 : 1.6, !body );
        height( tiny ? 0.6 : sc70 ? 1.1 : 1.45 );
        level();
        std::string w = dashed( word.find( "SOT23" ) == 0 || word == "TSOT23" ? word : word );
        r.footprintName = w + ( pins == 3 && word.find( "SOT23" ) != std::string::npos ? "" : "-" + std::to_string( pins ) );
        break;
    }

    case FAMILY::BGA:
    {
        r.wizard = "ipc_bga";

        if( e <= 0 )
            e = 0.8;

        int cols = 0, rows = 0;

        if( aPins )
        {
            static const std::string ROWS = "ABCDEFGHJKLMNPRTUVWY";

            for( const PIN& pin : aPins->pins )
            {
                size_t l = 0;

                while( l < pin.number.size() && isupper( (unsigned char) pin.number[l] ) )
                    l++;

                if( l < 1 || l > 2 || l >= pin.number.size() )
                    continue;

                int    c = atoi( pin.number.c_str() + l );
                size_t ri = ROWS.find( pin.number[l - 1] );

                if( ri == std::string::npos )
                    continue;

                int row = (int) ri + ( l == 2 ? ( (int) ROWS.find( pin.number[0] ) + 1 ) * (int) ROWS.size() : 0 );
                cols = std::max( cols, c );
                rows = std::max( rows, row + 1 );
                r.extra.padNames.push_back( pin.number );
            }
        }

        const DIM* dD = findDim( p, { "D" } );
        const DIM* dE = findDim( p, { "E" } );
        const DIM* d1 = findDim( p, { "D1" } );
        const DIM* e1 = findDim( p, { "E1" } );

        if( cols <= 0 )
            cols = d1 ? (int) std::lround( d1->mid() / e ) + 1 : (int) std::lround( std::sqrt( std::max( 1, pins ) ) );

        if( rows <= 0 )
            rows = e1 ? (int) std::lround( e1->mid() / e ) + 1 : cols;

        double D = dD ? dD->mid() : p.bodyX > 0 ? p.bodyX : ( cols + 1 ) * e;
        double E = dE ? dE->mid() : p.bodyY > 0 ? p.bodyY : ( rows + 1 ) * e;
        r.set( "Columns", cols, false );
        r.set( "Rows", rows, false );
        r.set( "Pitch", e, !de && p.pitch <= 0 );
        r.set( "Ball diameter", db ? db->mid() : std::round( e * 0.5 * 100 ) / 100, !db );
        r.set( "Body length", D, !dD && !( p.bodyX > 0 ) );
        r.set( "Body width", E, !dE && !( p.bodyY > 0 ) );
        height( word == "WLCSP" ? 0.6 : 1.2 );
        level();
        r.footprintName = word + "-" + std::to_string( aPins ? (int) aPins->pins.size() : cols * rows ) + "_"
                          + short_( D ) + "x" + short_( E ) + "mm_Layout" + std::to_string( cols ) + "x"
                          + std::to_string( rows ) + "_P" + short_( e ) + "mm";
        break;
    }

    case FAMILY::DIP:
    {
        r.wizard = "ipc_dip";

        if( e <= 0 )
            e = 2.54;

        const DIM* row = findDim( p, { "eA", "EA", "e1", "E" } );
        const DIM* body = findDim( p, { "E1" } );
        const DIM* len = findDim( p, { "D" } );
        const DIM* c = findDim( p, { "c" } );
        double     spacing = row ? row->mid() : pins >= 24 ? 15.24 : 7.62;
        // a row spacing read from E (the lead span outside) can be a little over the 0.3"/0.6" grid
        r.set( "Pins", pins, false );
        r.set( "Pitch", e, !de && p.pitch <= 0 );
        r.set( "Row spacing", spacing, !row );
        r.set( "Lead width max", db ? db->hi() : 0.56, !db );
        r.set( "Lead thickness max", c ? c->hi() : 0.36, !c );
        r.set( "Body length", len ? len->mid() : pins / 2 * e, !len );
        r.set( "Body width", body ? body->mid() : spacing - 1.27, !body );
        height( 5.33 );
        level();
        r.footprintName = "DIP-" + std::to_string( pins ) + "_W" + short_( spacing ) + "mm";
        break;
    }

    default: break;
    }

    // the pad names the pin list gives (a numbering that is not 1 … n, e.g. a SOT whose pins skip)
    if( aPins && p.family != FAMILY::BGA )
    {
        std::vector<std::string> names;
        bool                     plain = true;

        for( const PIN& pin : aPins->pins )
        {
            if( pin.number == ep && !ep.empty() )
                continue;

            names.push_back( pin.number );
        }

        std::sort( names.begin(), names.end(),
                   []( const std::string& a, const std::string& b )
                   {
                       bool da = !a.empty() && std::all_of( a.begin(), a.end(), ::isdigit );
                       bool db_ = !b.empty() && std::all_of( b.begin(), b.end(), ::isdigit );

                       if( da && db_ )
                           return std::stol( a ) < std::stol( b );

                       return da > db_ || ( da == db_ && a < b );
                   } );

        for( size_t i = 0; i < names.size(); i++ )
            plain = plain && names[i] == std::to_string( i + 1 );

        if( !plain && (int) names.size() == pins )
            r.extra.padNames = names;
    }

    r.extra.epName = ep;
    return r;
}

json proposalJson( const PROPOSAL& r )
{
    json values = json::object();

    for( const auto& [k, v] : r.values )
        values[k] = v;

    json extra = json::object();

    if( !r.extra.padNames.empty() )
        extra["padNames"] = r.extra.padNames;

    if( !r.extra.epName.empty() )
        extra["epName"] = r.extra.epName;

    if( r.extra.pinsX > 0 )
    {
        extra["pinsX"] = r.extra.pinsX;
        extra["pinsY"] = r.extra.pinsY;
    }

    return { { "wizard", r.wizard },     { "values", values },
             { "estimated", r.estimated }, { "notes", r.notes },
             { "extra", extra },         { "footprintName", r.footprintName } };
}

json dimJson( const DIM& d )
{
    json o = json::object();

    if( !std::isnan( d.min ) )
        o["min"] = d.min;

    if( !std::isnan( d.nom ) )
        o["nom"] = d.nom;

    if( !std::isnan( d.max ) )
        o["max"] = d.max;

    return o;
}

json pinJson( const PIN& p )
{
    return { { "number", p.number },
             { "name", p.name },
             { "type", p.type },
             { "etype", PinElectricalType( p ) },
             { "description", p.description } };
}

} // anonymous namespace


json PackageProposal( const PACKAGE_INFO& aPackage, const PIN_SET* aPins )
{
    return proposalJson( propose( aPackage, aPins ) );
}


json DatasheetInfoJson( const DATASHEET_INFO& aInfo )
{
    json sets = json::array();

    for( const PIN_SET& s : aInfo.pinSets )
    {
        json pins = json::array();

        for( const PIN& p : s.pins )
            pins.push_back( pinJson( p ) );

        sets.push_back( { { "label", s.label },
                          { "source", s.source },
                          { "key", s.key },
                          { "page", s.page },
                          { "bga", s.bga },
                          { "pins", pins } } );
    }

    json packages = json::array();
    int  best = -1, bestScore = -1;

    for( size_t i = 0; i < aInfo.packages.size(); i++ )
    {
        const PACKAGE_INFO& p = aInfo.packages[i];
        int                 set = MatchPinSet( aInfo, p );
        json                dims = json::object();

        for( const auto& [k, d] : p.dims )
            dims[k] = dimJson( d );

        json j = { { "name", p.name },
                   { "key", p.key },
                   { "family", FamilyName( p.family ) },
                   { "familyWord", p.familyWord },
                   { "pins", p.pins },
                   { "bodyX", p.bodyX },
                   { "bodyY", p.bodyY },
                   { "pitch", p.pitch },
                   { "pages", p.pages },
                   { "dimsPage", p.dimsPage },
                   { "dims", dims },
                   { "pinSet", set } };

        if( p.family != FAMILY::NONE )
            j["proposal"] = PackageProposal( p, set >= 0 ? &aInfo.pinSets[set] : nullptr );

        // the package to open with: one the wizard can draw, with its dimension table and its pin list
        int score = ( p.family != FAMILY::NONE ? 4 : 0 ) + ( p.dimsPage ? 2 : 0 ) + ( set >= 0 ? 1 : 0 );

        if( score > bestScore )
        {
            best = (int) i;
            bestScore = score;
        }

        packages.push_back( j );
    }

    int set = best >= 0 ? MatchPinSet( aInfo, aInfo.packages[best] ) : ( aInfo.pinSets.empty() ? -1 : 0 );

    return { { "part", aInfo.part },
             { "pageCount", aInfo.pageCount },
             { "packages", packages },
             { "pinSets", sets },
             { "package", best },
             { "pinSet", set } };
}


json DatasheetBuildJson( const json& aRequest )
{
    json        warnings = json::array();
    SYMBOL_SPEC spec;
    spec.name = aRequest.value( "name", std::string() );

    // a symbol name KiCad accepts: no spaces, colons or slashes
    for( char& c : spec.name )
        if( c == ' ' || c == ':' || c == '/' || c == '\\' || c == '"' )
            c = '_';

    if( spec.name.empty() )
        spec.name = "PART";

    spec.reference = aRequest.value( "reference", std::string( "U" ) );
    spec.datasheet = aRequest.value( "datasheet", std::string() );
    spec.description = aRequest.value( "description", std::string() );
    spec.keywords = aRequest.value( "keywords", std::string() );

    if( aRequest.contains( "pins" ) && aRequest["pins"].is_array() )
    {
        for( const json& j : aRequest["pins"] )
        {
            PIN p;
            p.number = j.value( "number", std::string() );
            p.name = j.value( "name", std::string() );
            // the type the person chose (KiCad's word) wins over the table's
            p.type = j.value( "etype", j.value( "type", std::string() ) );

            if( p.number.empty() )
                continue;

            spec.pins.push_back( p );
        }
    }

    json answer = json::object();
    std::string footprintName;
    std::string library = aRequest.value( "footprintLibrary", std::string() );

    if( aRequest.contains( "footprint" ) && aRequest["footprint"].is_object() )
    {
        const json& f = aRequest["footprint"];
        std::map<std::string, std::string> values;

        if( f.contains( "values" ) && f["values"].is_object() )
            for( auto it = f["values"].begin(); it != f["values"].end(); ++it )
                values[it.key()] = it.value().is_string() ? it.value().get<std::string>() : it.value().dump();

        IPC_EXTRA   extra;
        const json& x = f.value( "extra", json::object() );

        if( x.contains( "padNames" ) && x["padNames"].is_array() )
            for( const json& n : x["padNames"] )
                if( n.is_string() )
                    extra.padNames.push_back( n.get<std::string>() );

        extra.epName = x.value( "epName", std::string() );
        extra.pinsX = x.value( "pinsX", 0 );
        extra.pinsY = x.value( "pinsY", 0 );
        extra.name = f.value( "name", std::string() );
        extra.description = spec.name + ( spec.description.empty() ? "" : ", " + spec.description );

        IPC_BUILT built = IpcBuild( f.value( "wizard", std::string() ), values, &extra );
        answer["footprint"] = built.footprint.empty() ? json() : json( built.footprint );
        answer["messages"] = built.messages;
        footprintName = built.name;

        if( !built.footprint.empty() )
        {
            // every symbol pin needs a pad of its number and back
            std::set<std::string> pads;
            size_t                at = 0;
            const std::string&    t = built.footprint;

            while( ( at = t.find( "\t(pad \"", at ) ) != std::string::npos )
            {
                at += 7;
                size_t end = t.find( '"', at );
                pads.insert( t.substr( at, end - at ) );
            }

            pads.erase( "" );
            std::set<std::string> numbers;

            for( const PIN& p : spec.pins )
            {
                numbers.insert( p.number );

                if( !pads.count( p.number ) )
                    warnings.push_back( "Pin " + p.number + " (" + p.name + ") has no pad in the footprint" );
            }

            for( const std::string& pad : pads )
                if( !spec.pins.empty() && !numbers.count( pad ) )
                    warnings.push_back( "Pad " + pad + " has no pin in the symbol" );
        }
    }

    if( !footprintName.empty() )
        spec.footprint = ( library.empty() ? std::string() : library + ":" ) + footprintName;
    else
        spec.footprint = aRequest.value( "footprintId", std::string() );

    if( !spec.pins.empty() )
    {
        answer["symbol"] = BuildSymbolLibrary( spec );
        answer["symbolName"] = spec.name;
    }
    else
    {
        answer["symbol"] = json();
        warnings.push_back( "No pins: no symbol" );
    }

    answer["footprintName"] = footprintName;
    answer["footprintId"] = spec.footprint;
    answer["warnings"] = warnings;
    return answer;
}


json DatasheetPartJson( const json& aRequest, const std::string& aPdfBytes )
{
    std::string op = aRequest.value( "op", std::string( "read" ) );

    if( op == "read" )
    {
        if( aPdfBytes.empty() )
            return { { "error", "no PDF" } };

        PDF_TEXT text = ReadPdfText( aPdfBytes, aRequest.value( "maxPages", 400 ) );

        if( !text.error.empty() && text.pages.empty() )
            return { { "error", text.error } };

        json answer = DatasheetInfoJson( ReadDatasheet( text ) );

        if( !text.error.empty() )
            answer["notice"] = text.error;

        return answer;
    }

    if( op == "build" )
        return DatasheetBuildJson( aRequest );

    // the power facts (supply current, quiescent current, thermal resistances, efficiency) for design_inputs
    if( op == "power" )
        return DatasheetPowerJson( aRequest, aPdfBytes );

    if( op == "ipc" )
        return IpcWizardJson( aRequest );

    if( op == "wizards" )
    {
        json list = json::array();

        for( const IPC_WIZARD& w : IpcWizards() )
        {
            json pages = json::array();

            for( const IPC_PAGE& pg : w.pages )
            {
                json params = json::array();

                for( const IPC_PARAM& p : pg.params )
                    params.push_back( { { "name", p.name }, { "value", p.value }, { "units", p.units }, { "hint", p.hint } } );

                pages.push_back( { { "name", pg.name }, { "params", params } } );
            }

            list.push_back( { { "id", w.id }, { "name", w.name }, { "description", w.description }, { "pages", pages } } );
        }

        return { { "wizards", list } };
    }

    return { { "error", "unknown op \"" + op + "\"" } };
}

std::string FootprintFileText( const std::string& aFootprint, int aVersion )
{
    // after `(footprint "name"`: skip the quoted name, keeping escaped quotes
    size_t start = aFootprint.find( "(footprint" );

    if( start == std::string::npos )
        return aFootprint;

    size_t q = aFootprint.find( '"', start );

    if( q == std::string::npos )
        return aFootprint;

    size_t e = q + 1;

    while( e < aFootprint.size() && aFootprint[e] != '"' )
        e += aFootprint[e] == '\\' ? 2 : 1;

    if( e >= aFootprint.size() )
        return aFootprint;

    if( aFootprint.compare( aFootprint.find( '(', e ), 8, "(version" ) == 0 )
        return aFootprint;      // already a file

    return aFootprint.substr( 0, e + 1 ) + "\n\t(version " + std::to_string( aVersion )
           + ")\n\t(generator \"pcbnew\")\n\t(generator_version \"10.99\")" + aFootprint.substr( e + 1 );
}


} // namespace DATASHEET
