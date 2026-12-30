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

// A line-for-line port of server/web/domains/pcb/parts/{bom,lifecycle,bom-checks,supply}.ts: keep the two in step
// (tools/wasm-engine/compare/bom-compare.cjs runs both on the same input).

#include <collab/vendor_bom.h>

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstdio>
#include <limits>
#include <map>
#include <optional>
#include <regex>
#include <set>

namespace VENDOR_BOM
{

const char* const CHOICES_FIELD = "Part Choices";

namespace
{

const std::regex::flag_type RE = std::regex::ECMAScript;
const std::regex::flag_type REI = std::regex::ECMAScript | std::regex::icase;

std::string str( const json& j, const char* k )
{
    if( !j.is_object() )
        return std::string();

    auto it = j.find( k );
    return it != j.end() && it->is_string() ? it->get<std::string>() : std::string();
}

bool isNum( const json& j, const char* k )
{
    return j.is_object() && j.contains( k ) && j[k].is_number();
}

double num( const json& j, const char* k, double aDefault = 0 )
{
    return isNum( j, k ) ? j[k].get<double>() : aDefault;
}

std::string trim( const std::string& s )
{
    size_t a = s.find_first_not_of( " \t\r\n\f\v" ), b = s.find_last_not_of( " \t\r\n\f\v" );
    return a == std::string::npos ? std::string() : s.substr( a, b - a + 1 );
}

std::string lower( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return (char) std::tolower( c ); } );
    return s;
}

std::string upper( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return (char) std::toupper( c ); } );
    return s;
}

std::string join( const std::vector<std::string>& v, const std::string& sep )
{
    std::string out;

    for( size_t i = 0; i < v.size(); i++ )
        out += ( i ? sep : "" ) + v[i];

    return out;
}

std::vector<std::string> strings( const json& j )
{
    std::vector<std::string> out;

    if( j.is_array() )
    {
        for( const json& s : j )
        {
            if( s.is_string() )
                out.push_back( s.get<std::string>() );
        }
    }

    return out;
}

/// "n word" / "n words"
std::string plural( long long n, const std::string& w )
{
    return std::to_string( n ) + " " + w + ( n == 1 ? "" : "s" );
}

/// The part's figure: stock is a number or null (no figure).
std::optional<double> stockOf( const json& p )
{
    if( isNum( p, "stock" ) )
        return p["stock"].get<double>();

    return std::nullopt;
}

const json& partOf( const json& aLine )
{
    static const json none;
    auto it = aLine.find( "part" );
    return it != aLine.end() && it->is_object() ? *it : none;
}

int refCount( const json& aLine )
{
    return aLine.contains( "refs" ) && aLine["refs"].is_array() ? (int) aLine["refs"].size() : 0;
}

std::string firstRef( const json& aLine )
{
    std::vector<std::string> r = strings( aLine.value( "refs", json::array() ) );
    return r.empty() ? std::string() : r[0];
}

std::string csvCell( const std::string& s )
{
    if( s.find_first_of( "\",\n" ) == std::string::npos )
        return s;

    std::string out = "\"";

    for( char c : s )
        out += c == '"' ? std::string( "\"\"" ) : std::string( 1, c );

    return out + "\"";
}

std::string csv( const std::vector<std::vector<std::string>>& rows )
{
    std::string out;

    for( const auto& r : rows )
    {
        for( size_t i = 0; i < r.size(); i++ )
            out += ( i ? "," : "" ) + csvCell( r[i] );

        out += "\r\n";
    }

    return out;
}

} // namespace


// ------------------------------------------------------------------------------------------------ numbers

std::string JsNum( double v )
{
    if( std::isnan( v ) )
        return "NaN";

    if( std::isinf( v ) )
        return v > 0 ? "Infinity" : "-Infinity";

    if( v == 0 )
        return "0";

    char buf[64];
    double a = std::fabs( v );

    if( a >= 1e-6 && a < 1e21 )
    {
        auto r = std::to_chars( buf, buf + sizeof( buf ), v, std::chars_format::fixed );
        return std::string( buf, r.ptr );
    }

    // 1e-7, 1.5e+21: JavaScript writes the exponent with its sign and no leading zeros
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


std::string ToFixed( double v, int d )
{
    // Number.prototype.toFixed: the n nearest to v * 10^d from v's exact value, the larger n on a tie
    char buf[512];
    std::snprintf( buf, sizeof( buf ), "%.*f", d, v );
    char exact[512];
    std::snprintf( exact, sizeof( exact ), "%.60f", v );
    std::string e( exact );
    size_t      dot = e.find( '.' );

    if( dot != std::string::npos && e.size() > dot + 1 + d )
    {
        std::string rest = e.substr( dot + 1 + d );

        if( rest[0] == '5' && rest.find_first_not_of( '0', 1 ) == std::string::npos )
        {
            // an exact tie: round away from zero (the larger n for a positive v)
            double scale = std::pow( 10.0, d );
            double n = v >= 0 ? std::ceil( v * scale ) : std::floor( v * scale );
            std::snprintf( buf, sizeof( buf ), "%.*f", d, n / scale );
        }
    }

    return buf;
}


std::string Grouped( double v )
{
    // toLocaleString("en-US") of a number: groups of three, at most three decimals
    bool        neg = v < 0;
    double      a = std::fabs( v );
    double      r = std::round( a * 1000 ) / 1000;
    long long   whole = (long long) std::floor( r );
    std::string w = std::to_string( whole ), out;

    for( size_t i = 0; i < w.size(); i++ )
    {
        if( i && ( w.size() - i ) % 3 == 0 )
            out += ',';

        out += w[i];
    }

    double frac = r - (double) whole;

    if( frac > 1e-9 )
    {
        std::string f = ToFixed( frac, 3 ).substr( 1 );

        while( !f.empty() && f.back() == '0' )
            f.pop_back();

        if( f != "." )
            out += f;
    }

    return ( neg && ( whole || frac > 1e-9 ) ? "-" : "" ) + out;
}


int NaturalCompare( const std::string& a, const std::string& b )
{
    // localeCompare( b, "en", { numeric: true } ) on references: digit runs by value, letters without case first
    size_t i = 0, j = 0;

    while( i < a.size() && j < b.size() )
    {
        unsigned char ca = a[i], cb = b[j];

        if( std::isdigit( ca ) && std::isdigit( cb ) )
        {
            size_t i2 = i, j2 = j;

            while( i2 < a.size() && std::isdigit( (unsigned char) a[i2] ) )
                i2++;

            while( j2 < b.size() && std::isdigit( (unsigned char) b[j2] ) )
                j2++;

            std::string na = a.substr( i, i2 - i ), nb = b.substr( j, j2 - j );
            size_t      za = na.find_first_not_of( '0' ), zb = nb.find_first_not_of( '0' );
            na = za == std::string::npos ? "" : na.substr( za );
            nb = zb == std::string::npos ? "" : nb.substr( zb );

            if( na.size() != nb.size() )
                return na.size() < nb.size() ? -1 : 1;

            if( na != nb )
                return na < nb ? -1 : 1;

            i = i2;
            j = j2;
            continue;
        }

        // ICU puts punctuation before digits before letters
        auto cls = []( unsigned char c ) { return std::isalpha( c ) ? 2 : std::isdigit( c ) ? 1 : 0; };

        if( cls( ca ) != cls( cb ) )
            return cls( ca ) < cls( cb ) ? -1 : 1;

        int la = std::tolower( ca ), lb = std::tolower( cb );

        if( la != lb )
            return la < lb ? -1 : 1;

        i++;
        j++;
    }

    if( i < a.size() || j < b.size() )
        return i < a.size() ? 1 : -1;

    // the same letters: lower case first, as ICU's tertiary strength does
    for( size_t k = 0; k < std::min( a.size(), b.size() ); k++ )
    {
        if( a[k] != b[k] )
            return std::islower( (unsigned char) a[k] ) ? -1 : 1;
    }

    return 0;
}


// ------------------------------------------------------------------------------------------------ bom.ts

json VendorRef( const FIELDS& aFields )
{
    static const std::vector<std::pair<std::string, std::regex>> VENDOR_FIELDS = {
        { "lcsc", std::regex( R"(^(lcsc|jlc|jlcpcb)(\s*(part|pn|p\/n))?\s*(#|no\.?|number)?$)", REI ) },
        { "mouser", std::regex( R"(^mouser(\s*(part|pn|p\/n))?\s*(#|no\.?|number)?$)", REI ) },
        { "digikey", std::regex( R"(^digi-?key(\s*(part|pn|p\/n))?\s*(#|no\.?|number)?$)", REI ) },
        { "farnell", std::regex( R"(^(farnell|newark|element14)(\s*(part|pn|p\/n|order\s*code))?\s*(#|no\.?|number)?$)", REI ) },
    };
    static const std::regex MPN_FIELD(
            R"(^(mpn|mfr\.?\s*(part|pn|p\/n)(\s*(#|no\.?|number))?|manufacturer\s*part(\s*(#|no\.?|number))?|part\s*number)$)",
            REI );
    static const std::regex MAKER_FIELD( R"(^(manufacturer|mfr\.?|mfg\.?)$)", REI );

    std::optional<std::string> vendor;
    std::string                vendorId, mpn, manufacturer;

    for( const auto& [name, value] : aFields )
    {
        std::string v = trim( value );

        if( v.empty() || v == "~" )
            continue;

        if( mpn.empty() && std::regex_search( name, MPN_FIELD ) )
            mpn = v;

        if( manufacturer.empty() && std::regex_search( name, MAKER_FIELD ) )
            manufacturer = v;

        for( const auto& [id, re] : VENDOR_FIELDS )
        {
            // LCSC first: it has the drawings and the assembly stock
            if( std::regex_search( trim( name ), re ) && ( !vendor || ( id == "lcsc" && *vendor != "lcsc" ) ) )
            {
                vendor = id;
                vendorId = v;
            }
        }
    }

    return { { "vendor", vendor ? json( *vendor ) : json() },
             { "vendorId", vendorId },
             { "mpn", mpn },
             { "manufacturer", manufacturer } };
}


json Collect( const std::vector<BOM_PART>& aParts, bool aIsSch )
{
    std::vector<json>          order;    // the lines in the order they were made
    std::map<std::string, int> byKey;
    std::set<std::string>      seen;

    for( const BOM_PART& part : aParts )
    {
        std::map<std::string, std::string> f;

        // fieldsOf writes out[name] = value in order, so the LAST of two same-named properties wins
        for( const auto& [k, v] : part.fields )
            f[k] = v;

        std::string ref = !f["Reference"].empty() ? f["Reference"] : part.ref;

        if( ref.empty() || ref[0] == '#' )
            continue;

        if( aIsSch && seen.count( ref ) )
        {
            // another unit of the same part
            if( part.sheet.empty() )
            {
                for( json& l : order )
                {
                    std::vector<std::string> refs = strings( l["refs"] );

                    if( std::find( refs.begin(), refs.end(), ref ) != refs.end() )
                    {
                        l["ids"].push_back( part.id );
                        break;
                    }
                }
            }

            continue;
        }

        seen.insert( ref );
        json        v = VendorRef( part.fields );
        std::string value = !f["Value"].empty() ? f["Value"] : part.value;
        std::string footprint = aIsSch ? f["Footprint"] : part.footprint;
        std::string name = part.symbol;

        for( const char* field : { "Part Name", "Name", "Symbol" } )
        {
            if( !f[field].empty() && f[field] != "~" )
            {
                name = f[field];
                break;
            }
        }

        std::string key = !v["vendor"].is_null()
                                  ? v["vendor"].get<std::string>() + ":" + v["vendorId"].get<std::string>()
                                  : "?" + value + "|" + footprint + "|" + v["mpn"].get<std::string>();

        // Do not group two different order codes just because their values and packages agree.
        if( v["vendor"].is_null() && ( !name.empty() || !str( v, "manufacturer" ).empty() ) )
            key += "|" + name + "|" + str( v, "manufacturer" );

        auto it = byKey.find( key );

        if( it == byKey.end() )
        {
            json fields = json::object();

            for( const auto& [k, val] : part.fields )
                fields[k] = f[k];

            json line = { { "key", key },
                          { "refs", json::array() },
                          { "ids", json::array() },
                          { "value", value },
                          { "footprint", footprint },
                          { "vendor", v["vendor"] },
                          { "vendorId", v["vendorId"] },
                          { "mpn", v["mpn"] },
                          { "manufacturer", v["manufacturer"] },
                          { "part", nullptr },
                          { "err", "" },
                          { "loading", false },
                          { "elsewhere", json::array() },
                          { "fields", fields } };

            if( !name.empty() )
                line["name"] = name;

            if( !f[CHOICES_FIELD].empty() )
                line["choices"] = f[CHOICES_FIELD];

            byKey[key] = (int) order.size();
            order.push_back( line );
            it = byKey.find( key );
        }
        else if( !order[it->second].contains( "choices" ) && !f[CHOICES_FIELD].empty() )
        {
            order[it->second]["choices"] = f[CHOICES_FIELD];
        }

        json& line = order[it->second];
        line["refs"].push_back( ref );

        if( part.sheet.empty() )
        {
            line["ids"].push_back( part.id );
        }
        else
        {
            std::vector<std::string> el = strings( line["elsewhere"] );

            if( std::find( el.begin(), el.end(), part.sheet ) == el.end() )
                line["elsewhere"].push_back( part.sheet );
        }
    }

    for( json& l : order )
    {
        std::vector<std::string> refs = strings( l["refs"] );
        std::stable_sort( refs.begin(), refs.end(),
                          []( const std::string& a, const std::string& b ) { return NaturalCompare( a, b ) < 0; } );
        l["refs"] = refs;
    }

    std::stable_sort( order.begin(), order.end(),
                      []( const json& a, const json& b ) { return NaturalCompare( firstRef( a ), firstRef( b ) ) < 0; } );

    return json( order );
}


json PriceAt( const json& aPrices, double aQty )
{
    std::vector<json> breaks;

    if( aPrices.is_array() )
        breaks.assign( aPrices.begin(), aPrices.end() );

    std::stable_sort( breaks.begin(), breaks.end(),
                      []( const json& a, const json& b ) { return num( a, "qty" ) < num( b, "qty" ); } );
    json best;

    for( const json& b : breaks )
    {
        if( num( b, "qty" ) <= aQty || best.is_null() )
            best = b;
    }

    return best;
}


json Totals( const json& aLines, int aBoards )
{
    long long   parts = 0, matched = 0, shortLines = 0;
    double      cost = 0;
    std::string currency = "USD";

    for( const json& l : aLines )
    {
        double need = (double) refCount( l ) * aBoards;
        parts += refCount( l );
        const json& p = partOf( l );

        if( p.is_null() )
            continue;

        matched++;
        json pr = PriceAt( p.value( "prices", json::array() ), need );

        if( !pr.is_null() )
        {
            cost += num( pr, "price" ) * need;
            std::string c = str( pr, "currency" );
            currency = c.empty() ? currency : c;
        }

        std::optional<double> st = stockOf( p );

        if( st && *st < need )
            shortLines++;
    }

    return { { "parts", parts }, { "lines", aLines.size() }, { "matched", matched }, { "cost", cost },
             { "currency", currency }, { "short", shortLines } };
}


std::string JlcCsv( const json& aLines )
{
    std::vector<std::vector<std::string>> rows = { { "Comment", "Designator", "Footprint", "LCSC Part #" } };

    for( const json& l : aLines )
    {
        std::string fp = str( l, "footprint" );
        size_t      c = fp.find( ':' );
        rows.push_back( { str( l, "value" ), join( strings( l["refs"] ), "," ),
                          c != std::string::npos ? fp.substr( c + 1 ) : fp,
                          str( l, "vendor" ) == "lcsc" ? str( l, "vendorId" ) : std::string() } );
    }

    return csv( rows );
}


std::string FullCsv( const json& aLines, int aBoards )
{
    std::vector<std::vector<std::string>> rows = { { "References", "Qty", "Value", "Footprint", "Vendor",
                                                     "Vendor Part #", "MPN", "Manufacturer", "Description",
                                                     "Lifecycle", "Status", "Stock", "Unit Price", "Line Total",
                                                     "Currency", "Datasheet" } };

    for( const json& l : aLines )
    {
        double      need = (double) refCount( l ) * aBoards;
        const json& p = partOf( l );
        bool        has = !p.is_null();
        json        pr = has ? PriceAt( p.value( "prices", json::array() ), need ) : json();
        std::string mpn = has && !str( p, "mpn" ).empty() ? str( p, "mpn" ) : str( l, "mpn" );
        std::string maker = has && !str( p, "manufacturer" ).empty() ? str( p, "manufacturer" )
                                                                      : str( l, "manufacturer" );
        std::optional<double> st = has ? stockOf( p ) : std::nullopt;

        rows.push_back( { join( strings( l["refs"] ), " " ), JsNum( need ), str( l, "value" ), str( l, "footprint" ),
                          has ? str( p, "vendor_name" ) : str( l, "vendor" ), str( l, "vendorId" ), mpn, maker,
                          has ? str( p, "description" ) : "", has ? str( p, "lifecycle" ) : "",
                          has ? PartHealth( p, need )["why"].get<std::string>() : "",
                          st ? JsNum( *st ) : "", !pr.is_null() ? JsNum( num( pr, "price" ) ) : "",
                          !pr.is_null() ? ToFixed( num( pr, "price" ) * need, 4 ) : "",
                          !pr.is_null() ? str( pr, "currency" ) : "", has ? str( p, "datasheet" ) : "" } );
    }

    return csv( rows );
}


// ------------------------------------------------------------------------------------------------ lifecycle.ts

std::string LifecycleOf( const std::string& aStatus )
{
    static const std::regex SEP( "[_-]+", RE );
    std::string             s = std::regex_replace( lower( trim( aStatus ) ), SEP, " " );

    auto has = [&]( const char* re ) { return std::regex_search( s, std::regex( re, RE ) ); };

    if( s.empty() )
        return "unknown";

    if( has( R"(obsolete|no longer manufactured|end of life|\beol\b)" ) )
        return has( R"(end of life|\beol\b)" ) && !has( "obsolete" ) ? "lastbuy" : "obsolete";

    if( has( R"(last time buy|\bltb\b)" ) )
        return "lastbuy";

    if( has( R"(not (recommended )?for new design|\bnrnd\b|not recommended)" ) )
        return "nrnd";

    if( has( "discontinued|no longer stocked" ) )
        return "discontinued";

    if( has( "preliminary|pre release|sample" ) )
        return "preliminary";

    if( has( "new product" ) )
        return "new";

    if( has( "active|stocked|production|direct ship|in stock" ) )
        return "active";

    return "unknown";
}


namespace
{

struct LIFE
{
    const char* severity;
    const char* label;
    const char* why;
};

const std::map<std::string, LIFE>& lifeTable()
{
    static const std::map<std::string, LIFE> t = {
        { "active", { "ok", "Active", "in production" } },
        { "new", { "ok", "New", "a new product" } },
        { "unknown", { "ok", "", "" } },
        { "preliminary", { "info", "Preliminary", "not yet in full production" } },
        { "nrnd", { "warn", "NRND", "not recommended for new designs" } },
        { "discontinued", { "warn", "Discontinued", "no longer stocked by the vendor" } },
        { "lastbuy", { "bad", "Last buy", "end of life: last time buy" } },
        { "obsolete", { "bad", "Obsolete", "obsolete: no longer made" } },
    };
    return t;
}

int sevRank( const std::string& s )
{
    return s == "ok" ? 0 : s == "info" ? 1 : s == "warn" ? 2 : 3;
}

std::string worse( const std::string& a, const std::string& b )
{
    return sevRank( a ) >= sevRank( b ) ? a : b;
}

} // namespace


json PartHealth( const json& aPart, double aNeed )
{
    if( !aPart.is_object() )
        return { { "severity", "ok" }, { "label", "" }, { "why", "" }, { "lifecycle", "unknown" } };

    std::string              lc = LifecycleOf( str( aPart, "lifecycle" ) );
    const LIFE&              l = lifeTable().at( lc );
    std::string              severity = l.severity;
    std::vector<std::string> labels, why;

    if( *l.label && lc != "active" && lc != "new" )
        labels.push_back( l.label );

    if( *l.why && severity != "ok" )
        why.push_back( l.why );

    std::optional<double> stock = stockOf( aPart );
    std::string           vn = str( aPart, "vendor_name" );
    std::string           at = vn.empty() ? "" : " at " + vn;

    if( stock )
    {
        if( *stock <= 0 )
        {
            severity = worse( severity, "bad" );
            labels.push_back( "No stock" );
            why.push_back( "none in stock" + at );
        }
        else if( *stock < aNeed )
        {
            severity = worse( severity, "bad" );
            labels.push_back( "Short" );
            why.push_back( "only " + Grouped( *stock ) + " in stock" + at + ", " + Grouped( aNeed ) + " needed" );
        }
        else if( *stock < aNeed * 5 )
        {
            severity = worse( severity, "warn" );
            labels.push_back( "Low stock" );
            why.push_back( Grouped( *stock ) + " in stock" + at + ": under five builds' worth" );
        }
    }

    std::string label = join( labels, " \xC2\xB7 " );

    if( label.empty() )
        label = lc == "active" || lc == "new" ? l.label : "";

    return { { "severity", severity },
             { "label", label },
             { "why", why.empty() ? std::string( l.why ) : join( why, "; " ) },
             { "lifecycle", lc } };
}


json RiskCounts( const json& aLines, int aBoards )
{
    int obsolete = 0, nrnd = 0, stock = 0, low = 0;

    for( const json& l : aLines )
    {
        const json& p = partOf( l );

        if( p.is_null() )
            continue;

        double      need = (double) refCount( l ) * aBoards;
        std::string lc = LifecycleOf( str( p, "lifecycle" ) );

        if( lc == "obsolete" || lc == "lastbuy" )
            obsolete++;
        else if( lc == "nrnd" || lc == "discontinued" )
            nrnd++;

        if( std::optional<double> s = stockOf( p ) )
        {
            if( *s < need )
                stock++;
            else if( *s < need * 5 )
                low++;
        }
    }

    return { { "obsolete", obsolete }, { "nrnd", nrnd }, { "stock", stock }, { "low", low } };
}


std::string RiskText( const json& c )
{
    std::vector<std::string> out;

    if( int n = c.value( "obsolete", 0 ) )
        out.push_back( std::to_string( n ) + " obsolete or end of life" );

    if( int n = c.value( "nrnd", 0 ) )
        out.push_back( std::to_string( n ) + " not for new designs" );

    if( int n = c.value( "stock", 0 ) )
        out.push_back( std::to_string( n ) + " short of stock" );

    if( int n = c.value( "low", 0 ) )
        out.push_back( std::to_string( n ) + " low on stock" );

    return join( out, " \xC2\xB7 " );
}


// ------------------------------------------------------------------------------------------------ bom-checks.ts

namespace
{

json choice( const json& aVendor, const std::string& aId, const std::string& aMpn )
{
    return { { "vendor", aVendor }, { "id", aId }, { "mpn", aMpn } };
}

bool sameChoice( const json& a, const json& b )
{
    if( !a["vendor"].is_null() )
        return a["vendor"] == b["vendor"] && lower( str( a, "id" ) ) == lower( str( b, "id" ) );

    return b["vendor"].is_null() && lower( str( a, "mpn" ) ) == lower( str( b, "mpn" ) );
}

std::string formatChoices( const json& aList )
{
    std::vector<json> out;

    for( const json& c : aList )
    {
        if( std::none_of( out.begin(), out.end(), [&]( const json& d ) { return sameChoice( c, d ); } ) )
            out.push_back( c );
    }

    std::vector<std::string> t;

    for( const json& c : out )
        t.push_back( ChoiceText( c ) );

    return join( t, "; " );
}

/// The line's own part as a choice, or null.
json choiceOf( const json& l )
{
    if( !l["vendor"].is_null() && l["vendor"].is_string() )
        return choice( l["vendor"], str( l, "vendorId" ), str( l, "mpn" ) );

    if( !str( l, "mpn" ).empty() )
        return choice( nullptr, "", str( l, "mpn" ) );

    return json();
}

std::string normValue( const std::string& s )
{
    // trim, lower case, no white space, µ and μ as u, no ω and no "ohm"
    std::string t = lower( trim( s ) ), out;
    static const std::regex WS( R"(\s+)", RE );
    t = std::regex_replace( t, WS, "" );
    // the micro sign U+00B5 and the Greek mu U+03BC
    t = std::regex_replace( t, std::regex( "\xC2\xB5|\xCE\xBC", RE ), "u" );
    // the Greek small omega U+03C9 (String.toLowerCase made the capital one small) and "ohm"
    t = std::regex_replace( t, std::regex( "\xCF\x89|ohm", RE ), "" );
    return t;
}

std::string fpName( const std::string& s )
{
    size_t c = s.find( ':' );
    return lower( c != std::string::npos ? s.substr( c + 1 ) : s );
}

std::string jsLower( const std::string& s )
{
    // toLowerCase of the capital omega U+03A9 and the ohm sign U+2126 (both become U+03C9) and of ASCII
    std::string t = lower( s );
    t = std::regex_replace( t, std::regex( "\xCE\xA9|\xE2\x84\xA6", RE ), "\xCF\x89" );
    return t;
}

} // namespace


json ParseChoices( const std::string& aText )
{
    static const std::map<std::string, std::string> VENDOR_IDS = {
        { "lcsc", "lcsc" },       { "jlc", "lcsc" },       { "jlcpcb", "lcsc" },     { "mouser", "mouser" },
        { "digikey", "digikey" }, { "digi-key", "digikey" }, { "farnell", "farnell" }, { "newark", "farnell" },
        { "element14", "farnell" }, { "mpn", "" } };
    static const std::regex SPLIT( "[;\n]+", RE );
    static const std::regex ONE( R"(^([A-Za-z0-9-]+)\s*[:=]\s*([\s\S]+)$)", RE );

    json out = json::array();

    for( std::sregex_token_iterator it( aText.begin(), aText.end(), SPLIT, -1 ), end; it != end; ++it )
    {
        std::string t = trim( *it );

        if( t.empty() || t == "~" )
            continue;

        std::smatch m;

        if( std::regex_match( t, m, ONE ) )
        {
            auto v = VENDOR_IDS.find( lower( m[1].str() ) );

            if( v != VENDOR_IDS.end() )
            {
                if( !v->second.empty() )
                    out.push_back( choice( v->second, trim( m[2].str() ), "" ) );
                else
                    out.push_back( choice( nullptr, "", trim( m[2].str() ) ) );

                continue;
            }
        }

        out.push_back( choice( nullptr, "", t ) );
    }

    return out;
}


std::string ChoiceText( const json& c )
{
    if( c["vendor"].is_string() )
    {
        std::string v = c["vendor"].get<std::string>();
        std::string name = v == "lcsc" ? "LCSC" : v == "digikey" ? "DigiKey" : v == "mouser" ? "Mouser"
                                                                           : v == "farnell" ? "Farnell" : v;
        return name + ":" + str( c, "id" );
    }

    return "MPN:" + str( c, "mpn" );
}


std::string FootprintSize( const std::string& fp )
{
    static const std::regex R( R"((?:^|[_\-:])(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)(?:[_\-]|Metric|$))", RE );
    std::smatch m;
    return std::regex_search( fp, m, R ) ? m[1].str() : std::string();
}


std::string PackageSize( const std::string& pkg )
{
    static const std::regex R( R"(\b(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)\b)", RE );
    std::smatch m;
    return std::regex_search( pkg, m, R ) ? m[1].str() : std::string();
}


json BomChecks( const json& aLines, int aBoards )
{
    std::vector<json> out;
    auto add = [&]( const char* code, const char* sev, const json& refs, const json& keys, const std::string& text,
                    const json& alt = json() )
    {
        json c = { { "code", code }, { "severity", sev }, { "refs", refs }, { "keys", keys }, { "text", text } };

        if( !alt.is_null() )
            c["alternate"] = alt;

        out.push_back( c );
    };

    for( const json& l : aLines )
    {
        double      need = (double) refCount( l ) * std::max( 1, aBoards );
        json        refs = l.value( "refs", json::array() );
        json        keys = json::array( { str( l, "key" ) } );
        std::string value = str( l, "value" ), vendorId = str( l, "vendorId" ), mpn = str( l, "mpn" );
        std::string refsText = join( strings( refs ), ", " );
        bool        hasVendor = l["vendor"].is_string();

        if( trim( value ).empty() || value == "~" )
            add( "missing_value", "warning", refs, keys, refsText + ": no value" );

        if( !hasVendor && mpn.empty() )
        {
            add( "no_part_choice", "error", refs, keys,
                 ( value.empty() ? firstRef( l ) : value )
                         + ": no vendor part or manufacturer part number, so it cannot be bought" );
            continue;
        }

        const json& p = partOf( l );

        if( !str( l, "err" ).empty() && p.is_null() )
            add( "not_found", "error", refs, keys, ( vendorId.empty() ? mpn : vendorId ) + ": " + str( l, "err" ) );

        if( p.is_null() )
            continue;

        json me = choiceOf( l );
        json others = json::array();

        for( const json& c : ParseChoices( str( l, "choices" ) ) )
        {
            if( me.is_null() || !sameChoice( c, me ) )
                others.push_back( c );
        }

        json        okAlt = others.empty() ? json() : others[0];
        std::string lc = LifecycleOf( str( p, "lifecycle" ) );
        std::string pm = str( p, "mpn" ).empty() ? vendorId : str( p, "mpn" );
        std::string altText = okAlt.is_null() ? "" : "; approved alternate " + ChoiceText( okAlt );

        if( lc == "obsolete" || lc == "lastbuy" )
        {
            add( "obsolete", "error", refs, keys,
                 pm + ": " + ( lc == "obsolete" ? "obsolete" : "last time buy" )
                         + ( okAlt.is_null() ? "; no approved alternate" : altText ),
                 okAlt );
        }
        else if( lc == "nrnd" || lc == "discontinued" )
        {
            add( "nrnd", "warning", refs, keys,
                 pm + ": " + ( lc == "nrnd" ? "not recommended for new designs" : "discontinued by the vendor" )
                         + altText,
                 okAlt );
        }

        if( std::optional<double> st = stockOf( p ) )
        {
            std::string vn = str( p, "vendor_name" ).empty() ? str( l, "vendor" ) : str( p, "vendor_name" );

            if( *st < need )
                add( "out_of_stock", "error", refs, keys,
                     pm + ": " + JsNum( *st ) + " in stock at " + vn + ", " + JsNum( need ) + " needed" + altText, okAlt );
            else if( *st < need * 5 )
                add( "low_stock", "warning", refs, keys,
                     pm + ": " + JsNum( *st ) + " in stock, less than five builds (" + JsNum( need * 5 ) + ")" );
        }

        std::string fs = FootprintSize( str( l, "footprint" ) ), ps = PackageSize( str( p, "package" ) );

        if( !fs.empty() && !ps.empty() && fs != ps )
            add( "package_mismatch", "error", refs, keys, pm + " is a " + ps + " part on a " + fs + " footprint" );
    }

    // the same part on lines that differ, and the same value bought as different parts (in the order first seen)
    std::vector<std::pair<std::string, std::vector<const json*>>> byPart, byValue;

    auto bucket = [&]( std::vector<std::pair<std::string, std::vector<const json*>>>& m, const std::string& k,
                       const json* l )
    {
        for( auto& [key, ls] : m )
        {
            if( key == k )
            {
                ls.push_back( l );
                return;
            }
        }

        m.push_back( { k, { l } } );
    };

    for( const json& l : aLines )
    {
        std::string pk = l["vendor"].is_string() ? l["vendor"].get<std::string>() + ":" + lower( str( l, "vendorId" ) )
                         : !str( l, "mpn" ).empty() ? "mpn:" + lower( str( l, "mpn" ) )
                                                     : "";

        if( !pk.empty() )
            bucket( byPart, pk, &l );

        std::string nv = normValue( jsLower( str( l, "value" ) ) );
        std::string vk = nv + "|" + fpName( str( l, "footprint" ) );

        if( !nv.empty() && !str( l, "footprint" ).empty() )
            bucket( byValue, vk, &l );
    }

    for( const auto& [k, ls] : byPart )
    {
        std::set<std::string> vals;

        for( const json* l : ls )
            vals.insert( normValue( jsLower( str( *l, "value" ) ) ) + "|" + fpName( str( *l, "footprint" ) ) );

        if( vals.size() < 2 )
            continue;

        json                     refs = json::array(), keys = json::array();
        std::vector<std::string> used;

        for( const json* l : ls )
        {
            for( const json& r : ( *l )["refs"] )
                refs.push_back( r );

            keys.push_back( str( *l, "key" ) );
            std::string fn = fpName( str( *l, "footprint" ) );
            used.push_back( str( *l, "value" ) + " (" + ( fn.empty() ? "no footprint" : fn ) + ")" );
        }

        std::string name = k.rfind( "mpn:", 0 ) == 0 ? k.substr( 4 ) : k;
        add( "duplicate_part", "warning", refs, keys, name + " is used for " + join( used, " and " ) );
    }

    for( const auto& [k, ls] : byValue )
    {
        std::vector<std::string> parts;   // a Set: first-seen order

        for( const json* l : ls )
        {
            std::string p = ( *l )["vendor"].is_string()
                                    ? ( *l )["vendor"].get<std::string>() + ":" + str( *l, "vendorId" )
                                    : !str( *l, "mpn" ).empty() ? "mpn:" + str( *l, "mpn" ) : "";

            if( !p.empty() && std::find( parts.begin(), parts.end(), p ) == parts.end() )
                parts.push_back( p );
        }

        if( parts.size() < 2 )
            continue;

        json refs = json::array(), keys = json::array();

        for( const json* l : ls )
        {
            for( const json& r : ( *l )["refs"] )
                refs.push_back( r );

            keys.push_back( str( *l, "key" ) );
        }

        add( "inconsistent_part", "info", refs, keys,
             str( *ls[0], "value" ) + " " + fpName( str( *ls[0], "footprint" ) ) + " is bought as "
                     + std::to_string( parts.size() ) + " different parts (" + join( parts, ", " )
                     + "): one part would order fewer lines" );
    }

    auto order = []( const json& c )
    {
        std::string s = str( c, "severity" );
        return s == "error" ? 0 : s == "warning" ? 1 : 2;
    };

    std::stable_sort( out.begin(), out.end(), [&]( const json& a, const json& b ) { return order( a ) < order( b ); } );
    return json( out );
}


std::string AlternateQuery( const json& l )
{
    std::string size = FootprintSize( str( l, "footprint" ) );
    std::string value = str( l, "value" );
    std::string v = !value.empty() && value != "~" ? value : "";
    static const std::regex PASSIVE( R"(^[RCLDF]\d|^FB\d)", REI );
    bool        passive = std::regex_search( firstRef( l ), PASSIVE ) && !v.empty();
    std::vector<std::string> vs;

    for( const std::string& s : { v, size } )
    {
        if( !s.empty() )
            vs.push_back( s );
    }

    if( passive )
        return join( vs, " " );

    if( !str( l, "mpn" ).empty() )
        return str( l, "mpn" );

    if( !partOf( l ).is_null() && !str( partOf( l ), "mpn" ).empty() )
        return str( partOf( l ), "mpn" );

    return join( vs, " " );
}


json RankAlternates( const json& l, const json& aHits, int aBoards )
{
    double      need = (double) refCount( l ) * std::max( 1, aBoards );
    std::string size = FootprintSize( str( l, "footprint" ) );
    json        me = choiceOf( l );

    struct ROW
    {
        json                  row;
        int                   bad;
        std::optional<double> unit;
    };

    std::vector<ROW> rows;

    for( const json& p : aHits )
    {
        if( !me.is_null() && me["vendor"].is_string() && str( p, "vendor" ) == me["vendor"].get<std::string>()
            && lower( str( p, "vendor_id" ) ) == lower( str( me, "id" ) ) )
        {
            continue;
        }

        std::string ps = PackageSize( str( p, "package" ) );

        if( !size.empty() && !ps.empty() && ps != size )
            continue;

        json h = PartHealth( p, need );
        json pr = PriceAt( p.value( "prices", json::array() ), need );
        std::vector<std::string> why;

        if( h["severity"] != "ok" && !h["why"].get<std::string>().empty() )
            why.push_back( h["why"] );

        if( !size.empty() && ps == size )
            why.push_back( size );

        if( std::optional<double> st = stockOf( p ) )
            why.push_back( JsNum( *st ) + " in stock" );

        json r = p;
        r["why"] = join( why, ", " );
        r["unit"] = pr.is_null() ? json() : json( num( pr, "price" ) );
        std::string sev = h["severity"];
        rows.push_back( { r, sev == "bad" ? 2 : sev == "warn" ? 1 : 0,
                          pr.is_null() ? std::nullopt : std::optional<double>( num( pr, "price" ) ) } );
    }

    std::stable_sort( rows.begin(), rows.end(),
                      []( const ROW& a, const ROW& b )
                      {
                          if( a.bad != b.bad )
                              return a.bad < b.bad;

                          if( !a.unit != !b.unit )
                              return !!a.unit;

                          return a.unit.value_or( 0 ) < b.unit.value_or( 0 );
                      } );

    json out = json::array();

    for( const ROW& r : rows )
        out.push_back( r.row );

    return out;
}


json SwitchFields( const json& l, const json& aNextFields, const json& aNext )
{
    json was = choiceOf( l );
    json list = json::array();

    for( const json& c : ParseChoices( str( l, "choices" ) ) )
    {
        if( !sameChoice( c, aNext ) )
            list.push_back( c );
    }

    if( !was.is_null() && !sameChoice( was, aNext ) )
        list.insert( list.begin(), was );

    json out = aNextFields.is_object() ? aNextFields : json::object();

    if( !list.empty() )
        out[CHOICES_FIELD] = formatChoices( list );

    return out;
}


// ------------------------------------------------------------------------------------------------ supply.ts

namespace
{

double usdPer( const std::string& aCurrency )
{
    static const std::map<std::string, double> USD_PER = {
        { "USD", 1 },     { "EUR", 1.08 },  { "GBP", 1.27 },  { "CHF", 1.13 },   { "CAD", 0.73 },
        { "AUD", 0.66 },  { "NZD", 0.6 },   { "SGD", 0.74 },  { "HKD", 0.128 },  { "CNY", 0.14 },
        { "INR", 0.012 }, { "MYR", 0.21 },  { "SEK", 0.094 }, { "DKK", 0.145 },  { "NOK", 0.093 },
        { "PLN", 0.25 },  { "CZK", 0.043 }, { "HUF", 0.0028 }, { "JPY", 0.0067 } };
    auto it = USD_PER.find( upper( aCurrency.empty() ? "USD" : aCurrency ) );
    return it != USD_PER.end() ? it->second : 1;
}

double toUsd( double aAmount, const std::string& aCurrency )
{
    return aAmount * usdPer( aCurrency );
}

double usdOr( const json& p, double aDefault )
{
    return p["usd"].is_number() ? p["usd"].get<double>() : aDefault;
}

} // namespace


json PriceOffer( const json& o, double aNeed )
{
    std::vector<json> breaks;

    if( o.contains( "prices" ) && o["prices"].is_array() )
    {
        for( const json& b : o["prices"] )
        {
            if( b.is_object() && num( b, "price" ) > 0 && num( b, "qty" ) > 0 )
                breaks.push_back( b );
        }
    }

    std::stable_sort( breaks.begin(), breaks.end(),
                      []( const json& a, const json& b ) { return num( a, "qty" ) < num( b, "qty" ); } );

    double buy = breaks.empty() ? aNeed : std::max( aNeed, num( breaks[0], "qty" ) );
    json   b;

    for( const json& x : breaks )
    {
        if( num( x, "qty" ) <= buy )
            b = x;
    }

    std::string currency = !b.is_null() && !str( b, "currency" ).empty() ? str( b, "currency" )
                           : !breaks.empty() && !str( breaks[0], "currency" ).empty() ? str( breaks[0], "currency" )
                                                                                      : "USD";
    json unit = b.is_null() ? json() : json( num( b, "price" ) );
    json total = unit.is_null() ? json() : json( unit.get<double>() * buy );

    return { { "offer", o },
             { "buy", buy },
             { "unit", unit },
             { "total", total },
             { "currency", currency },
             { "usd", total.is_null() ? json() : json( toUsd( total.get<double>(), currency ) ) },
             { "covers", isNum( o, "stock" ) && o["stock"].get<double>() >= aNeed } };
}


json BestOffer( const json& aOffers, double aNeed )
{
    std::vector<json> priced, ok;

    for( const json& o : aOffers )
        priced.push_back( PriceOffer( o, aNeed ) );

    for( const json& p : priced )
    {
        if( p["covers"].get<bool>() && p["usd"].is_number() )
            ok.push_back( p );
    }

    std::stable_sort( ok.begin(), ok.end(),
                      []( const json& a, const json& b ) { return a["usd"].get<double>() < b["usd"].get<double>(); } );

    if( !ok.empty() )
        return ok[0];

    const double INF = std::numeric_limits<double>::infinity();
    std::stable_sort( priced.begin(), priced.end(),
                      [&]( const json& a, const json& b )
                      {
                          double sa = num( a["offer"], "stock" ), sb = num( b["offer"], "stock" );

                          if( sa != sb )
                              return sb < sa;

                          double ua = usdOr( a, INF ), ub = usdOr( b, INF );
                          return ua < ub && !( std::isinf( ua ) && std::isinf( ub ) );
                      } );

    return priced.empty() ? json() : priced[0];
}


json SupplyRisk( const json& aOffers, double aNeed, int aAlternates )
{
    std::vector<json> factors;
    auto add = [&]( const char* code, double points, const std::string& text )
    { factors.push_back( { { "code", code }, { "points", points }, { "text", text } } ); };

    // stock per distributor: its largest listing (cut tape and reel are one stock), in first-seen order
    std::vector<std::pair<std::string, double>> byVendor;

    for( const json& o : aOffers )
    {
        if( !isNum( o, "stock" ) )
            continue;

        std::string v = str( o, "vendor" );
        double      s = o["stock"].get<double>();
        auto it = std::find_if( byVendor.begin(), byVendor.end(), [&]( const auto& e ) { return e.first == v; } );

        if( it == byVendor.end() )
            byVendor.push_back( { v, std::max( 0.0, s ) } );
        else
            it->second = std::max( it->second, s );
    }

    double stock = 0;
    int    filling = 0;

    for( const auto& [v, s] : byVendor )
    {
        stock += s;
        filling += s >= aNeed ? 1 : 0;
    }

    std::optional<double> lead;

    for( const json& o : aOffers )
    {
        if( isNum( o, "lead_weeks" ) && o["lead_weeks"].get<double>() > 0 )
            lead = lead ? std::min( *lead, o["lead_weeks"].get<double>() ) : o["lead_weeks"].get<double>();
    }

    std::string worst;
    double      worstPts = 0;

    for( const json& o : aOffers )
    {
        std::string lc = LifecycleOf( str( o, "lifecycle" ) );
        double      pts = lc == "obsolete" || lc == "discontinued" ? 40 : lc == "lastbuy" ? 30 : lc == "nrnd" ? 20
                          : lc == "preliminary"                                          ? 5
                                                                                         : 0;

        if( pts > worstPts )
        {
            worstPts = pts;
            std::string vn = str( o, "vendor_name" ).empty() ? str( o, "vendor" ) : str( o, "vendor_name" );
            worst = str( o, "lifecycle" ) + " at " + vn;
        }
    }

    if( aOffers.empty() )
    {
        add( "no_offers", 60, "no distributor lists this part number" );
    }
    else
    {
        double builds = aNeed > 0 ? stock / aNeed : std::numeric_limits<double>::infinity();

        if( stock <= 0 )
            add( "no_stock", 40, "no distributor has any in stock" );
        else if( builds < 1 )
            add( "short", 30, "only " + Grouped( stock ) + " in stock across distributors, " + Grouped( aNeed ) + " needed" );
        else if( builds < 5 )
            add( "thin_stock", 15, "stock covers " + plural( (long long) std::floor( builds ), "build" ) );
        else if( builds < 20 )
            add( "thin_stock", 5, "stock covers " + JsNum( std::floor( builds ) ) + " builds" );

        if( lead )
        {
            double base = *lead > 26 ? 20 : *lead > 12 ? 10 : *lead > 8 ? 5 : 0;

            if( base )
            {
                add( "lead_time", builds < 5 ? base * 2 : base,
                     "factory lead time " + JsNum( *lead ) + " weeks"
                             + ( builds < 5 ? " and little stock to bridge it" : "" ) );
            }
        }

        if( stock > 0 )
        {
            if( filling == 1 )
                add( "single_distributor", 15, "only one distributor can fill the order" );
            else if( filling == 2 )
                add( "few_distributors", 5, "only two distributors can fill the order" );
        }

        if( worstPts )
            add( "lifecycle", worstPts, worst );
    }

    if( aAlternates <= 0 )
        add( "no_alternate", 10, "no approved alternate (single source)" );

    double sum = 0;

    for( const json& f : factors )
        sum += f["points"].get<double>();

    double score = std::min( 100.0, sum );

    return { { "score", score },
             { "level", score < 20 ? "low" : score < 40 ? "medium" : score < 70 ? "high" : "critical" },
             { "factors", factors },
             { "stock", stock },
             { "distributors", byVendor.size() },
             { "lead_weeks", lead ? json( *lead ) : json() },
             { "lifecycle", worst } };
}


json Summarize( const json& aLines, const json& aQuotes )
{
    std::map<std::string, json> q;

    if( aQuotes.is_array() )
    {
        for( const json& x : aQuotes )
            q[str( x, "key" )] = x;
    }

    json   out = json::array();
    double best = 0;
    int    priced = 0, unpriced = 0;
    json   risk = { { "low", 0 }, { "medium", 0 }, { "high", 0 }, { "critical", 0 } };

    struct VEND
    {
        std::string vendor, vendor_name, currency;
        int         lines = 0;
        double      total = 0;
    };

    std::vector<VEND> vend;   // first-seen order, as a Map

    for( const json& l : aLines )
    {
        std::string key = str( l, "key" );
        double      need = num( l, "need" );
        auto        it = q.find( key );
        json        offers = it != q.end() && it->second.contains( "offers" ) ? it->second["offers"] : json::array();
        json        b = BestOffer( offers, need );
        json        r;

        if( l.value( "chosen", false ) || !offers.empty() )
        {
            r = SupplyRisk( offers, need, (int) num( l, "alternates" ) );
            risk[r["level"].get<std::string>()] = risk[r["level"].get<std::string>()].get<int>() + 1;
        }

        if( !b.is_null() && b["usd"].is_number() )
        {
            best += b["usd"].get<double>();
            priced++;
        }
        else
        {
            unpriced++;
        }

        std::vector<std::pair<std::string, json>> perVendor;

        for( const json& o : offers )
        {
            json        p = PriceOffer( o, need );
            std::string v = str( o, "vendor" );
            auto have = std::find_if( perVendor.begin(), perVendor.end(), [&]( const auto& e ) { return e.first == v; } );

            if( p["covers"].get<bool>() && p["usd"].is_number()
                && ( have == perVendor.end() || !have->second["covers"].get<bool>()
                     || usdOr( have->second, std::numeric_limits<double>::infinity() ) > p["usd"].get<double>() ) )
            {
                if( have == perVendor.end() )
                    perVendor.push_back( { v, p } );
                else
                    have->second = p;
            }
        }

        for( const auto& [v, p] : perVendor )
        {
            auto e = std::find_if( vend.begin(), vend.end(), [&]( const VEND& x ) { return x.vendor == v; } );

            if( e == vend.end() )
            {
                std::string vn = str( p["offer"], "vendor_name" );
                vend.push_back( { v, vn.empty() ? v : vn, str( p, "currency" ), 0, 0 } );
                e = vend.end() - 1;
            }

            e->lines++;
            double total = p["total"].is_number() ? p["total"].get<double>() : 0;
            e->total += str( p, "currency" ) == e->currency ? total
                                                            : toUsd( total, str( p, "currency" ) ) / usdPer( e->currency );
        }

        json all = json::array();

        for( const json& o : offers )
            all.push_back( PriceOffer( o, need ) );

        out.push_back( { { "key", key }, { "need", need }, { "best", b }, { "risk", r }, { "offers", all } } );
    }

    std::stable_sort( vend.begin(), vend.end(),
                      []( const VEND& a, const VEND& b )
                      {
                          if( a.lines != b.lines )
                              return b.lines < a.lines;

                          return toUsd( a.total, a.currency ) < toUsd( b.total, b.currency );
                      } );

    json byVendor = json::array();

    for( const VEND& e : vend )
    {
        byVendor.push_back( { { "vendor", e.vendor }, { "vendor_name", e.vendor_name }, { "lines", e.lines },
                              { "total", e.total }, { "currency", e.currency },
                              { "complete", e.lines == (int) aLines.size() } } );
    }

    return { { "lines", out }, { "best_total_usd", best }, { "priced", priced }, { "unpriced", unpriced },
             { "by_vendor", byVendor }, { "risk", risk } };
}


json QuoteItems( const json& aLines )
{
    json out = json::array();

    for( const json& l : aLines )
    {
        bool hasVendor = l["vendor"].is_string() && !l["vendor"].get<std::string>().empty();

        if( str( l, "mpn" ).empty() && !( hasVendor && !str( l, "vendorId" ).empty() ) )
            continue;

        json item = { { "key", str( l, "key" ) } };

        if( !str( l, "mpn" ).empty() )
            item["mpn"] = str( l, "mpn" );

        if( !str( l, "manufacturer" ).empty() )
            item["manufacturer"] = str( l, "manufacturer" );

        if( hasVendor )
        {
            item["vendor"] = l["vendor"];
            item["id"] = str( l, "vendorId" );
        }

        out.push_back( item );
    }

    return out;
}


json PriceChipItem( const FIELDS& aFields, const std::string& aKey )
{
    json ref = VendorRef( aFields );
    bool hasVendor = ref["vendor"].is_string() && !str( ref, "vendorId" ).empty();

    if( str( ref, "mpn" ).empty() && !hasVendor )
        return nullptr;

    json item = { { "key", aKey } };

    if( !str( ref, "mpn" ).empty() )
        item["mpn"] = str( ref, "mpn" );

    if( !str( ref, "manufacturer" ).empty() )
        item["manufacturer"] = str( ref, "manufacturer" );

    if( hasVendor )
    {
        item["vendor"] = ref["vendor"];
        item["id"] = str( ref, "vendorId" );
    }

    return item;
}


std::string MoneyText( double aValue, const std::string& aCurrency )
{
    static const std::map<std::string, std::string> SIGN = {
        { "USD", "$" }, { "EUR", "\xE2\x82\xAC" }, { "GBP", "\xC2\xA3" }, { "CNY", "\xC2\xA5" }, { "JPY", "\xC2\xA5" },
        { "CAD", "CA$" }, { "AUD", "A$" }, { "INR", "\xE2\x82\xB9" } };
    std::string cur = upper( aCurrency.empty() ? "USD" : aCurrency );
    int         digits = aValue < 0.1 ? 4 : aValue < 10 ? 3 : 2;
    std::string n = ToFixed( aValue, digits );
    auto        it = SIGN.find( cur );

    return it != SIGN.end() ? it->second + n : n + " " + cur;
}


json ListingPrice( const json& aPrices, const json& aStock )
{
    json breaks = json::array();

    if( aPrices.is_array() )
    {
        for( const json& p : aPrices )
        {
            if( !p.is_object() || !p.contains( "price" ) || !p["price"].is_number() )
                continue;

            double      qty = p.contains( "qty" ) && p["qty"].is_number() ? p["qty"].get<double>() : 1;
            double      price = p["price"].get<double>();
            std::string cur = p.contains( "currency" ) && p["currency"].is_string() ? p["currency"].get<std::string>() : "";

            if( price <= 0 )
                continue;

            cur = upper( cur.empty() ? "USD" : cur );
            breaks.push_back( { { "qty", qty < 1 ? 1.0 : qty }, { "price", price }, { "currency", cur },
                                { "text", MoneyText( price, cur ) } } );
        }
    }

    std::stable_sort( breaks.begin(), breaks.end(),
                      []( const json& a, const json& b ) { return a["qty"].get<double>() < b["qty"].get<double>(); } );

    json out;
    out["breaks"] = breaks;
    std::string priceText = "No price";

    if( breaks.empty() )
    {
        out["unit"] = nullptr;
        out["currency"] = nullptr;
        out["min_qty"] = nullptr;
    }
    else
    {
        const json& first = breaks[0];
        out["unit"] = first["price"];
        out["currency"] = first["currency"];
        out["min_qty"] = first["qty"];
        priceText = first["text"].get<std::string>();

        if( first["qty"].get<double>() > 1 )
            priceText += " at " + Grouped( first["qty"].get<double>() ) + "+";
    }

    std::string stockText = "Stock unknown";

    if( aStock.is_number() )
    {
        double n = aStock.get<double>();
        out["stock"] = (long long) n;
        stockText = n <= 0 ? "Out of stock" : Grouped( n ) + " in stock";
    }
    else
    {
        out["stock"] = nullptr;
    }

    out["price_text"] = priceText;
    out["stock_text"] = stockText;
    out["text"] = priceText + " \xC2\xB7 " + stockText;
    return out;
}


json PriceChip( const FIELDS& aFields, const json& aQuoteLine, double aQty )
{
    json   ref = VendorRef( aFields );
    json   item = PriceChipItem( aFields, "chip" );
    double qty = aQty > 0 ? aQty : 1;

    if( item.is_null() )
    {
        return { { "state", "none" }, { "item", nullptr }, { "qty", qty }, { "level", "none" },
                 { "text", "No part number" },
                 { "why", "Add an MPN (with Manufacturer) or an LCSC, Mouser, DigiKey or Farnell part number field to see its price and stock." } };
    }

    if( !aQuoteLine.is_object() )
        return { { "state", "ask" }, { "item", item }, { "qty", qty }, { "level", "none" }, { "text", "Pricing..." }, { "why", "" } };

    json offers = aQuoteLine.contains( "offers" ) && aQuoteLine["offers"].is_array() ? aQuoteLine["offers"] : json::array();
    std::string mpn = !str( aQuoteLine, "mpn" ).empty() ? str( aQuoteLine, "mpn" ) : str( ref, "mpn" );
    std::string maker = !str( aQuoteLine, "manufacturer" ).empty() ? str( aQuoteLine, "manufacturer" ) : str( ref, "manufacturer" );

    // the alternates approved in Part Choices count against single sourcing
    int alternates = 0;

    for( const auto& [name, value] : aFields )
    {
        if( name == CHOICES_FIELD )
            alternates = (int) ParseChoices( value ).size();
    }

    json risk = SupplyRisk( offers, qty, alternates );
    json best = BestOffer( offers, qty );
    json factors = json::array();

    for( const json& f : risk["factors"] )
    {
        if( str( f, "code" ) != "no_alternate" )
            factors.push_back( str( f, "text" ) );
    }

    json out = { { "state", "unpriced" }, { "item", item }, { "qty", qty }, { "mpn", mpn }, { "manufacturer", maker },
                 { "stock", risk["stock"] }, { "distributors", risk["distributors"] }, { "lead_weeks", risk["lead_weeks"] },
                 { "level", risk["level"] }, { "score", risk["score"] }, { "factors", factors },
                 { "offers", (int) offers.size() } };

    std::string stock = Grouped( risk["stock"].get<double>() ) + " in stock";

    if( offers.empty() )
    {
        out["text"] = "Not listed";
        out["why"] = "no distributor lists " + ( mpn.empty() ? std::string( "this part" ) : mpn );
        out["level"] = "critical";
        return out;
    }

    if( best.is_null() || !best["unit"].is_number() )
    {
        out["text"] = "No price \xC2\xB7 " + stock;
        out["why"] = factors.empty() ? json( "no distributor gives a price" ) : factors[0];
        return out;
    }

    const json& o = best["offer"];
    json        health = PartHealth( o, qty );
    double      unit = best["unit"].get<double>();
    std::string currency = str( best, "currency" );

    out["state"] = "priced";
    out["unit"] = unit;
    out["currency"] = currency;
    out["buy"] = best["buy"];
    out["total"] = best["total"];
    out["usd"] = best["usd"];
    out["vendor"] = str( o, "vendor" );
    out["vendor_name"] = !str( o, "vendor_name" ).empty() ? str( o, "vendor_name" ) : str( o, "vendor" );
    out["vendor_id"] = str( o, "vendor_id" );
    out["url"] = str( o, "url" );
    out["lifecycle"] = health["lifecycle"];
    out["health"] = health["label"];
    out["text"] = MoneyText( unit, currency ) + " \xC2\xB7 " + stock;

    std::vector<std::string> why;
    why.push_back( MoneyText( unit, currency ) + " each at " + out["vendor_name"].get<std::string>() + " for "
                   + Grouped( best["buy"].get<double>() ) );

    for( const json& f : factors )
        why.push_back( f.get<std::string>() );

    out["why"] = join( why, "; " );
    return out;
}


json SummaryInput( const json& aLines, int aBoards )
{
    // bomview.ts: quantity for the boards, the approved alternates in Part Choices, and whether a part is chosen
    json out = json::array();

    for( const json& l : aLines )
    {
        out.push_back( { { "key", str( l, "key" ) },
                         { "need", (double) refCount( l ) * aBoards },
                         { "alternates", ParseChoices( str( l, "choices" ) ).size() },
                         { "chosen", l["vendor"].is_string() || !str( l, "mpn" ).empty() } } );
    }

    return out;
}


json BomJson( const json& aRequest, const json& aCollected )
{
    int  boards = std::max( 1, (int) num( aRequest, "boards", 1 ) );
    json lines = aRequest.contains( "lines" ) && aRequest["lines"].is_array() ? aRequest["lines"] : aCollected;

    if( aRequest.contains( "parts" ) && aRequest["parts"].is_object() )
    {
        const json& parts = aRequest["parts"];

        for( json& l : lines )
        {
            if( !l["vendor"].is_string() )
                continue;

            std::string k = l["vendor"].get<std::string>() + ":" + str( l, "vendorId" );

            if( !parts.contains( k ) )
                continue;

            const json& p = parts[k];

            if( p.is_object() && p.contains( "error" ) )
                l["err"] = str( p, "error" );
            else if( p.is_object() )
                l["part"] = p;
        }
    }

    json health = json::array();

    for( const json& l : lines )
        health.push_back( PartHealth( partOf( l ), (double) refCount( l ) * boards ) );

    json counts = RiskCounts( lines, boards );
    json out = { { "lines", lines },
                 { "health", health },
                 { "totals", Totals( lines, boards ) },
                 { "risk_counts", counts },
                 { "risk_text", RiskText( counts ) },
                 { "checks", BomChecks( lines, boards ) },
                 { "jlc_csv", JlcCsv( lines ) },
                 { "full_csv", FullCsv( lines, boards ) },
                 { "quote_items", QuoteItems( lines ) } };

    if( aRequest.contains( "quotes" ) && aRequest["quotes"].is_array() )
        out["supply"] = Summarize( SummaryInput( lines, boards ), aRequest["quotes"] );

    // a line's alternates: the search text, the hits ranked (rank: { line, hits }) and the fields that switch the line
    // to one of them (switch: { line, fields, next })
    if( aRequest.contains( "rank" ) && aRequest["rank"].is_object() )
    {
        const json& r = aRequest["rank"];
        size_t      i = (size_t) num( r, "line" );

        if( i < lines.size() )
        {
            out["alternate_query"] = AlternateQuery( lines[i] );
            out["ranked"] = RankAlternates( lines[i], r.value( "hits", json::array() ), boards );
        }
    }

    if( aRequest.contains( "switch" ) && aRequest["switch"].is_object() )
    {
        const json& r = aRequest["switch"];
        size_t      i = (size_t) num( r, "line" );

        if( i < lines.size() )
            out["switched"] = SwitchFields( lines[i], r.value( "fields", json::object() ), r.value( "next", json::object() ) );
    }

    if( aRequest.contains( "lifecycles" ) && aRequest["lifecycles"].is_array() )
    {
        json lc = json::array();

        for( const std::string& s : strings( aRequest["lifecycles"] ) )
            lc.push_back( LifecycleOf( s ) );

        out["lifecycles"] = lc;
    }

    if( aRequest.contains( "choices" ) && aRequest["choices"].is_string() )
        out["parsed_choices"] = ParseChoices( aRequest["choices"].get<std::string>() );

    return out;
}

} // namespace VENDOR_BOM
