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

#include "em_model.h"

#include <algorithm>
#include <functional>
#include <cmath>
#include <limits>
#include <map>
#include <set>

#include <board.h>
#include <footprint.h>
#include <pad.h>
#include <pcb_shape.h>
#include <pcb_text.h>
#include <pcb_track.h>
#include <zone.h>
#include <geometry/shape_poly_set.h>

#include "si_common.h"
#include "si_topology.h"

using json = nlohmann::json;

namespace ANALYSIS
{

namespace
{

const double INF = std::numeric_limits<double>::infinity();

int    iu( double aMm ) { return pcbIUScale.mmToIU( aMm ); }
double mmOf( int aIu ) { return pcbIUScale.IUTomm( aIu ); }

double r3( double v ) { return JR3( v ); }

bool isGnd( const std::string& n )
{
    return Rx( n, R"(^\/?(GND|AGND|DGND|PGND|GNDA|GNDD|GNDPWR|VSS|EARTH|0)$)" ) || Rx( n, R"(^\/?GND[_\-A-Z0-9]*$)" );
}

bool live( const std::string& n ) { return !n.empty() && !isGnd( n ) && !Rx( n, R"(^\/?unconnected-)" ); }

std::string bare( const std::string& n ) { return n.size() && n[0] == '/' ? n.substr( 1 ) : n; }

std::string prop( const PHYS_FP& f, const std::string& aName )
{
    for( const auto& [k, v] : f.fields )
    {
        if( k == aName )
            return v;
    }

    return std::string();
}

bool isConnector( const PHYS_FP& f ) { return Rx( f.ref, R"(^(J|P|CN|X)\d)" ); }
bool isCoax( const PHYS_FP& f )
{
    return Rx( f.lib + " " + f.value, R"(u\.?fl|sma\b|sma[-_]|ipex|mmcx|mhf|coax|w\.?fl|hirose_u)" );
}
bool isAntenna( const PHYS_FP& f )
{
    return ( Rx( f.ref, R"(^(AE|ANT)\d)" ) || Rx( f.lib + " " + f.value, "antenna" ) ) && !isCoax( f )
           && !Rx( f.lib + " " + f.value, R"(NFC|RFID|13\.56|QI\b|WPC|LOOP)" );
}
bool isChip( const PHYS_FP& f ) { return Rx( f.ref, R"(^(U|IC|M|MOD|Q)\d)" ); }

typedef std::array<double, 4> BOX;

BOX  emptyBox() { return { INF, INF, -INF, -INF }; }
BOX  grow( const BOX& b, double d ) { return { b[0] - d, b[1] - d, b[2] + d, b[3] + d }; }
void joinBox( std::optional<BOX>& a, const BOX& b )
{
    if( !a )
        a = b;
    else
        a = BOX{ std::min( ( *a )[0], b[0] ), std::min( ( *a )[1], b[1] ), std::max( ( *a )[2], b[2] ),
                 std::max( ( *a )[3], b[3] ) };
}

BOX boxOfRings( const RINGS& rs )
{
    BOX b = emptyBox();

    for( const RING& r : rs )
    {
        for( const PT& p : r )
        {
            b[0] = std::min( b[0], p.x );
            b[1] = std::min( b[1], p.y );
            b[2] = std::max( b[2], p.x );
            b[3] = std::max( b[3], p.y );
        }
    }

    return b;
}

bool boxOk( const BOX& b ) { return b[2] >= b[0] && b[3] >= b[1]; }

SHAPE_POLY_SET rectSet( const BOX& b )
{
    SHAPE_POLY_SET   s;
    SHAPE_LINE_CHAIN c;
    c.Append( iu( b[0] ), iu( b[1] ) );
    c.Append( iu( b[2] ), iu( b[1] ) );
    c.Append( iu( b[2] ), iu( b[3] ) );
    c.Append( iu( b[0] ), iu( b[3] ) );
    c.SetClosed( true );
    s.AddOutline( c );
    return s;
}

/// A copper set, ready for point tests.
struct CU_SET
{
    SHAPE_POLY_SET s;

    struct RINGF
    {
        std::vector<double> x, y;
        double              x0, y0, x1, y1;
    };

    struct POLYF
    {
        RINGF              outer;
        std::vector<RINGF> holes;
    };

    std::vector<POLYF> polys;

    static RINGF ringOf( const SHAPE_LINE_CHAIN& c )
    {
        RINGF r;
        r.x0 = r.y0 = 1e300;
        r.x1 = r.y1 = -1e300;

        for( int i = 0; i < c.PointCount(); i++ )
        {
            double x = c.CPoint( i ).x / 1e6, y = c.CPoint( i ).y / 1e6;
            r.x.push_back( x );
            r.y.push_back( y );
            r.x0 = std::min( r.x0, x );
            r.y0 = std::min( r.y0, y );
            r.x1 = std::max( r.x1, x );
            r.y1 = std::max( r.y1, y );
        }

        return r;
    }

    /// em-model.ts inside(): even-odd ray cast in floating point, so a probe on an edge decides as the web does
    static bool inRing( const RINGF& r, double x, double y )
    {
        if( x < r.x0 || x > r.x1 || y < r.y0 || y > r.y1 )
            return false;

        bool   c = false;
        size_t n = r.x.size();

        for( size_t i = 0, j = n - 1; i < n; j = i++ )
        {
            double xi = r.x[i], yi = r.y[i], xj = r.x[j], yj = r.y[j];

            if( ( yi > y ) != ( yj > y ) && x < ( xj - xi ) * ( y - yi ) / ( yj - yi ) + xi )
                c = !c;
        }

        return c;
    }

    void ready()
    {
        polys.clear();

        for( int o = 0; o < s.OutlineCount(); o++ )
        {
            POLYF p;
            p.outer = ringOf( s.COutline( o ) );

            for( int h = 0; h < s.HoleCount( o ); h++ )
                p.holes.push_back( ringOf( s.CHole( o, h ) ) );

            polys.push_back( std::move( p ) );
        }
    }

    bool in( double x, double y ) const
    {
        for( const POLYF& p : polys )
        {
            if( !inRing( p.outer, x, y ) )
                continue;

            bool hole = false;

            for( const RINGF& h : p.holes )
            {
                if( inRing( h, x, y ) )
                {
                    hole = true;
                    break;
                }
            }

            if( !hole )
                return true;
        }

        return false;
    }
};

/// Douglas-Peucker on a closed ring (tolerance mm), as em-model.ts simplify.
RING simplify( const RING& ring, double tol )
{
    if( ring.size() <= 8 )
        return ring;

    std::vector<uint8_t>             keep( ring.size(), 0 );
    std::vector<std::pair<int, int>> stack{ { 0, (int) ring.size() - 1 } };
    keep[0] = 1;
    keep[ring.size() - 1] = 1;

    while( !stack.empty() )
    {
        auto [a, b] = stack.back();
        stack.pop_back();
        int    best = -1;
        double d = tol;
        double ax = ring[a].x, ay = ring[a].y, bx = ring[b].x, by = ring[b].y;
        double L = std::hypot( bx - ax, by - ay );

        if( L == 0 )
            L = 1e-12;

        for( int i = a + 1; i < b; i++ )
        {
            double e = std::abs( ( bx - ax ) * ( ay - ring[i].y ) - ( ax - ring[i].x ) * ( by - ay ) ) / L;

            if( e > d )
            {
                d = e;
                best = i;
            }
        }

        if( best > 0 )
        {
            keep[best] = 1;
            stack.push_back( { a, best } );
            stack.push_back( { best, b } );
        }
    }

    RING out;

    for( size_t i = 0; i < ring.size(); i++ )
    {
        if( keep[i] )
            out.push_back( ring[i] );
    }

    return out.size() >= 3 ? out : ring;
}

RINGS outlinesOf( const SHAPE_POLY_SET& s )
{
    RINGS out;

    for( int i = 0; i < s.OutlineCount(); i++ )
    {
        const SHAPE_LINE_CHAIN& c = s.COutline( i );
        RING                    r;

        for( int k = 0; k < c.PointCount(); k++ )
            r.push_back( { mmOf( c.CPoint( k ).x ), mmOf( c.CPoint( k ).y ) } );

        out.push_back( std::move( r ) );
    }

    return out;
}

json pt3( double x, double y, double z ) { return json::array( { r3( x ), r3( y ), r3( z ) } ); }

const int MAXERR_MM100 = 5;   // 0.005 mm, as the analyses read pads

} // namespace


EM_OPTIONS EmOptionsFromJson( const json& a )
{
    EM_OPTIONS o;
    auto       s = [&]( const char* k ) { return a.contains( k ) && a[k].is_string() ? a[k].get<std::string>() : std::string(); };
    o.antenna = s( "antenna" );
    o.net = s( "net" );
    o.source = s( "source" );
    o.load = s( "load" );
    o.mode = s( "mode" ).empty() ? "auto" : s( "mode" );

    if( a.contains( "band_ghz" ) && a["band_ghz"].is_array() && a["band_ghz"].size() == 2
        && a["band_ghz"][1].get<double>() > a["band_ghz"][0].get<double>() )
    {
        o.band0 = a["band_ghz"][0].get<double>() * 1e9;
        o.band1 = a["band_ghz"][1].get<double>() * 1e9;
    }

    std::string q = s( "quality" );
    o.quality = q == "draft" || q == "fine" ? q : "normal";

    if( a.contains( "fmin_ghz" ) && a["fmin_ghz"].is_number() )
        o.fmin = a["fmin_ghz"].get<double>() * 1e9;

    if( a.contains( "fmax_ghz" ) && a["fmax_ghz"].is_number() )
        o.fmax = a["fmax_ghz"].get<double>() * 1e9;

    if( a.contains( "margin_mm" ) && a["margin_mm"].is_number() )
        o.margin = a["margin_mm"].get<double>();

    if( a.contains( "whole_board" ) && a["whole_board"].is_boolean() )
        o.wholeBoard = a["whole_board"].get<bool>();

    if( a.contains( "farfield" ) && a["farfield"].is_boolean() )
        o.farfield = a["farfield"].get<bool>();

    if( a.contains( "z0" ) && a["z0"].is_number() )
        o.z0 = a["z0"].get<double>();

    return o;
}


/// em-model.ts bandOf: the band a board's radio works in, from the chain's parts and the board's other parts.
static std::pair<std::pair<double, double>, std::string> bandOf( const PHYSICS& m,
                                                                 const std::vector<const PHYS_FP*>& chainParts )
{
    auto text = [&]( const std::vector<const PHYS_FP*>& fs )
    {
        std::string s;

        for( size_t i = 0; i < fs.size(); i++ )
        {
            const PHYS_FP* f = fs[i];
            std::string    mpn = prop( *f, "MPN" ), desc = prop( *f, "Description" );
            s += ( i ? " " : "" ) + f->lib + " " + f->value + " " + mpn + " " + desc;
        }

        return s;
    };

    std::vector<const PHYS_FP*> all;

    for( const PHYS_FP& f : m.footprints )
        all.push_back( &f );

    std::string local = text( chainParts ), every = text( all );

    auto pick = []( const std::string& s ) -> std::optional<std::pair<std::pair<double, double>, std::string>>
    {
        if( Rx( s, R"(\b(sx12[67]\d|sx127|sx126|rfm9[5-8]|llcc68|lora|868|915\b|e22-900|e220-900))" ) )
            return std::make_pair( std::make_pair( 863e6, 928e6 ), std::string( "a sub-GHz (LoRa, 868/915 MHz) part" ) );
        if( Rx( s, R"(\b433\b|cc1101|si4463)" ) )
            return std::make_pair( std::make_pair( 430e6, 440e6 ), std::string( "a 433 MHz part" ) );
        if( Rx( s, R"(gnss|gps|1575|ublox|neo-|max-m10|l76|l80|ag3335|patch)" ) )
            return std::make_pair( std::make_pair( 1559e6, 1610e6 ), std::string( "a GNSS part" ) );
        if( Rx( s, R"(\b5\.?8\s?ghz|5g8|5725|wifi6e|5\.?5\s?ghz)" ) )
            return std::make_pair( std::make_pair( 5150e6, 5850e6 ), std::string( "a 5 GHz part" ) );
        if( Rx( s, R"(uwb|dw1000|dw3000|qm33)" ) )
            return std::make_pair( std::make_pair( 6240e6, 8000e6 ), std::string( "a UWB part" ) );
        return std::nullopt;
    };

    if( auto p = pick( local ) )
        return *p;

    if( auto p = pick( every ) )
        return *p;

    return { { 2400e6, 2483.5e6 }, "2.4 GHz (Bluetooth, Wi-Fi, Zigbee), the usual band; pass band to change it" };
}


namespace
{

struct EM_STACK
{
    std::vector<std::pair<std::string, double>> layers;   ///< copper name, z
    struct D
    {
        double      z0, z1, er, tand;
        std::string name;
    };
    std::vector<D> diel;
    std::string    text;
    bool           assumed = false;
};

std::string fixed( double v, int d )
{
    char buf[64];
    std::snprintf( buf, sizeof buf, "%.*f", d, v );
    return buf;
}

/// em-model.ts stackOf: copper heights from the bottom of the board, the dielectrics between.
EM_STACK stackOf( const PHYSICS& aPhys )
{
    STACKUP  st = StackupOf( aPhys );
    EM_STACK s;
    double   total = 0;

    for( const STACKUP_LAYER& l : st.layers )
        total += l.copper ? 0 : l.thickness;

    double z = total;

    for( const STACKUP_LAYER& l : st.layers )
    {
        if( l.copper )
        {
            s.layers.push_back( { l.name, r3( z ) } );
        }
        else
        {
            s.diel.push_back( { r3( z - l.thickness ), r3( z ), l.er ? l.er : 4.4, l.tand, l.name } );
            z -= l.thickness;
        }
    }

    for( size_t i = 0; i < s.diel.size(); i++ )
    {
        const auto& d = s.diel[i];
        double      th = d.z1 - d.z0;
        s.text += ( i ? ", " : "" ) + d.name + " " + ( th >= 0.1 ? fixed( th, 2 ) : fixed( th, 3 ) ) + " mm er "
                  + Js( d.er );
    }

    s.assumed = st.assumed;
    return s;
}


/// The copper of one layer as the fabrication outputs draw it: drawings, footprint graphics and pads, tracks and
/// vias where they are flashed, zone fills.  Only items whose box meets aNear.
SHAPE_POLY_SET layerCopper( const BOARD* aBoard, PCB_LAYER_ID aLayer, const BOX& aNear )
{
    SHAPE_POLY_SET buf;
    int            err = pcbIUScale.mmToIU( MAXERR_MM100 / 1000.0 );
    BOX2I          near_( VECTOR2I( iu( aNear[0] ), iu( aNear[1] ) ),
                         VECTOR2L( iu( aNear[2] ) - iu( aNear[0] ), iu( aNear[3] ) - iu( aNear[1] ) ) );

    for( BOARD_ITEM* d : aBoard->Drawings() )
    {
        if( d->Type() == PCB_REFERENCE_IMAGE_T || d->Type() == PCB_GROUP_T || !d->IsOnLayer( aLayer ) )
            continue;

        if( !d->GetBoundingBox().Intersects( near_ ) )
            continue;

        d->TransformShapeToPolygon( buf, aLayer, 0, err, ERROR_INSIDE );
    }

    for( FOOTPRINT* fp : aBoard->Footprints() )
    {
        if( !fp->GetBoundingBox().Intersects( near_ ) )
            continue;

        fp->TransformPadsToPolySet( buf, aLayer, 0, err, ERROR_INSIDE );
        fp->TransformFPShapesToPolySet( buf, aLayer, 0, err, ERROR_INSIDE, true, true, false );
    }

    for( PCB_TRACK* t : aBoard->Tracks() )
    {
        if( !t->IsOnLayer( aLayer ) || !t->GetBoundingBox().Intersects( near_ ) )
            continue;

        if( t->Type() == PCB_VIA_T && !static_cast<PCB_VIA*>( t )->FlashLayer( aLayer ) )
            continue;

        t->TransformShapeToPolygon( buf, aLayer, 0, err, ERROR_INSIDE );
    }

    for( ZONE* z : aBoard->Zones() )
    {
        if( z->GetIsRuleArea() || !z->IsOnLayer( aLayer ) || !z->HasFilledPolysForLayer( aLayer ) )
            continue;

        if( !z->GetBoundingBox().Intersects( near_ ) )
            continue;

        buf.Append( *z->GetFilledPolysList( aLayer ) );
    }

    buf.Simplify();
    return buf;
}


/// The fills of the zones on a layer whose net passes aTest.
SHAPE_POLY_SET fillsOf( const BOARD* aBoard, PCB_LAYER_ID aLayer, const std::function<bool( const std::string& )>& aTest )
{
    SHAPE_POLY_SET buf;

    for( ZONE* z : aBoard->Zones() )
    {
        if( z->GetIsRuleArea() || !z->IsOnLayer( aLayer ) || !z->HasFilledPolysForLayer( aLayer ) )
            continue;

        std::string net = z->GetNetCode() > 0 ? z->GetNetname().ToStdString() : std::string();

        if( net.empty() || !aTest( net ) )
            continue;

        buf.Append( *z->GetFilledPolysList( aLayer ) );
    }

    buf.Simplify();
    return buf;
}

} // namespace


json FeedCircuitJson( const FEED_CIRCUIT& c )
{
    json els = json::array();

    for( const FEED_ELEMENT& e : c.elements )
    {
        if( e.kind == FEED_ELEMENT::LINE )
        {
            json j = { { "kind", "line" }, { "len", e.len },   { "w", e.w },   { "layer", e.layer },
                       { "er", e.er },     { "tand", e.tand }, { "h", e.h } };

            if( e.section )
            {
                json d = json::array();

                for( auto [th, er] : e.section->dielectrics )
                    d.push_back( { { "th", th }, { "er", er } } );

                j["section"] = { { "w", e.section->w },
                                 { "t", e.section->t },
                                 { "gap", e.section->gap },
                                 { "dielectrics", d },
                                 { "voidHalf", e.section->voidHalf },
                                 { "reference", e.section->reference } };
            }
            else
            {
                j["section"] = nullptr;
            }

            if( !e.note.empty() )
                j["note"] = e.note;

            els.push_back( j );
        }
        else if( e.kind == FEED_ELEMENT::VIA )
        {
            els.push_back( { { "kind", "via" }, { "L", e.viaL }, { "at", e.at } } );
        }
        else
        {
            json j = { { "kind", e.kind == FEED_ELEMENT::SERIES ? "series" : "shunt" }, { "ref", e.ref } };

            if( e.isShort )
                j["short"] = true;
            if( e.open )
                j["open"] = true;
            if( e.R )
                j["R"] = *e.R;
            if( e.L )
                j["L"] = *e.L;
            if( e.C )
                j["C"] = *e.C;

            els.push_back( j );
        }
    }

    return { { "elements", els }, { "z0", c.z0 }, { "ends", { c.ends[0], c.ends[1] } }, { "notes", c.notes } };
}


EM_PLAN EmModel( const BOARD* aBoard, const PHYSICS& m, const EM_OPTIONS& o )
{
    EM_PLAN                  plan;
    std::vector<std::string> notes;
    const int                NCU = (int) m.copper.size();

    if( NCU < 1 )
        throw ANALYSIS_ERROR( "The board has no copper layers." );

    std::map<std::string, int> fpByRef;

    for( size_t i = 0; i < m.footprints.size(); i++ )
        fpByRef.emplace( m.footprints[i].ref, (int) i );

    auto padName = [&]( int p ) { return m.footprints[m.pads[p].fp].ref + "." + m.pads[p].number; };
    auto fpOf = [&]( int p ) -> const PHYS_FP& { return m.footprints[m.pads[p].fp]; };

    auto padByName = [&]( const std::string& s ) -> int
    {
        std::string t = s;
        t.erase( 0, t.find_first_not_of( " \t" ) );
        t.erase( t.find_last_not_of( " \t" ) + 1 );
        std::vector<std::string> mm = RxMatch( t, R"(^([A-Za-z_]+\d+)[.:](.+)$)", false );

        if( mm.empty() )
            throw ANALYSIS_ERROR( "\"" + s + "\" is not a pad: write it as REF.PAD, for example U1.12." );

        auto f = fpByRef.find( mm[1] );

        if( f == fpByRef.end() )
            throw ANALYSIS_ERROR( "There is no " + mm[1] + " on the board." );

        const PHYS_FP& fp = m.footprints[f->second];

        for( int p : fp.pads )
        {
            if( m.pads[p].number == mm[2] )
                return p;
        }

        std::string have;
        int         k = 0;

        for( int p : fp.pads )
        {
            if( m.pads[p].number.empty() || k >= 12 )
                continue;

            have += ( k++ ? ", " : "" ) + m.pads[p].number;
        }

        throw ANALYSIS_ERROR( mm[1] + " has no pad " + mm[2] + " (it has " + have + ")." );
    };

    // pads by net, in the board's order
    std::vector<std::string>                 netOrder;
    std::map<std::string, std::vector<int>>  padsOn;

    for( const PHYS_FP& f : m.footprints )
    {
        for( int p : f.pads )
        {
            const std::string& n = m.pads[p].net;

            if( n.empty() )
                continue;

            if( !padsOn.count( n ) )
                netOrder.push_back( n );

            padsOn[n].push_back( p );
        }
    }

    auto netNamed = [&]( const std::string& n ) -> std::string
    {
        if( padsOn.count( n ) )
            return n;

        for( const std::string& k : netOrder )
        {
            if( bare( k ) == bare( n ) )
                return k;
        }

        return std::string();
    };

    auto padsOf = [&]( const std::string& n ) -> const std::vector<int>&
    {
        static const std::vector<int> none;
        auto                          it = padsOn.find( n );
        return it == padsOn.end() ? none : it->second;
    };

    auto isPassive2 = [&]( const PHYS_FP& f )
    {
        if( !Rx( f.ref, R"(^(R|C|L|FB|JP|SJ|NT)\d)" ) )
            return false;

        int n = 0;

        for( int p : f.pads )
            n += !m.pads[p].number.empty();

        return n == 2;
    };

    // ---- the antenna and the chain of nets that feeds it
    int antenna = -1;

    if( !o.antenna.empty() )
    {
        auto f = fpByRef.find( o.antenna );

        if( f == fpByRef.end() )
            throw ANALYSIS_ERROR( "There is no " + o.antenna + " on the board." );

        antenna = f->second;
    }
    else if( o.net.empty() )
    {
        std::vector<int> all;

        for( size_t i = 0; i < m.footprints.size(); i++ )
        {
            if( isAntenna( m.footprints[i] ) )
                all.push_back( (int) i );
        }

        if( all.size() > 1 )
        {
            std::string refs;

            for( size_t i = 0; i < all.size(); i++ )
                refs += ( i ? ", " : "" ) + m.footprints[all[i]].ref;

            notes.push_back( "The board has " + std::to_string( all.size() ) + " antennas (" + refs + "); "
                             + m.footprints[all[0]].ref + " is simulated. Pass antenna to choose another." );
        }

        antenna = all.empty() ? -1 : all[0];
    }

    std::vector<std::string> startNets;

    if( antenna >= 0 )
    {
        for( int p : m.footprints[antenna].pads )
        {
            if( live( m.pads[p].net ) )
                startNets.push_back( m.pads[p].net );
        }
    }

    if( !o.net.empty() )
    {
        std::string n = netNamed( o.net );

        if( n.empty() )
            throw ANALYSIS_ERROR( "There is no net " + o.net + " on the board." );

        startNets.push_back( n );
    }

    if( startNets.empty() )
    {
        throw ANALYSIS_ERROR( antenna >= 0 ? m.footprints[antenna].ref + "'s pads are on no signal net, so nothing drives it."
                                           : "There is no antenna on the board (a footprint AE1/ANT1 or with \"antenna\" "
                                             "in its name). Pass net (and source, load) to check a feed instead." );
    }

    std::vector<std::string> chain;
    std::set<std::string>    inChain;

    for( const std::string& n : startNets )
    {
        if( inChain.insert( n ).second )
            chain.push_back( n );
    }

    std::vector<int> parts;
    std::set<int>    seenParts;

    for( bool grew = true; grew; )
    {
        grew = false;
        std::vector<std::string> snap = chain;

        for( const std::string& net : snap )
        {
            for( int p : padsOf( net ) )
            {
                int f = m.pads[p].fp;

                if( seenParts.count( f ) || !isPassive2( m.footprints[f] ) )
                    continue;

                seenParts.insert( f );
                parts.push_back( f );

                for( int q : m.footprints[f].pads )
                {
                    const std::string& qn = m.pads[q].net;

                    if( live( qn ) && !inChain.count( qn ) )
                    {
                        inChain.insert( qn );
                        chain.push_back( qn );
                        grew = true;
                    }
                }
            }
        }
    }

    auto chainPads = [&]()
    {
        std::vector<int> out;

        for( const std::string& n : chain )
        {
            for( int p : padsOf( n ) )
                out.push_back( p );
        }

        return out;
    };

    // the pad that drives it: a chip pin on the chain
    int source = o.source.empty() ? -1 : padByName( o.source );

    if( source < 0 )
    {
        std::vector<int> cands;

        for( int p : chainPads() )
        {
            int f = m.pads[p].fp;

            if( f != antenna && !seenParts.count( f ) && !isCoax( m.footprints[f] ) )
                cands.push_back( p );
        }

        for( int p : cands )
        {
            if( isChip( fpOf( p ) ) )
            {
                source = p;
                break;
            }
        }

        if( source < 0 )
        {
            for( int p : cands )
            {
                if( !isConnector( fpOf( p ) ) )
                {
                    source = p;
                    break;
                }
            }
        }

        if( source < 0 && !cands.empty() )
            source = cands[0];
    }

    // a coax connector on the chain is a port of its own
    int load = o.load.empty() ? -1 : padByName( o.load );

    if( load < 0 && antenna < 0 )
    {
        for( int p : chainPads() )
        {
            if( isCoax( fpOf( p ) ) && p != source )
            {
                load = p;
                break;
            }
        }
    }

    if( source < 0 )
    {
        std::string names;

        for( size_t i = 0; i < chain.size(); i++ )
            names += ( i ? ", " : "" ) + bare( chain[i] );

        throw ANALYSIS_ERROR( "No chip pin drives " + names + ". Pass source (REF.PAD) for the pad the signal comes from." );
    }

    std::vector<const PHYS_FP*> chainParts;

    for( int f : parts )
        chainParts.push_back( &m.footprints[f] );

    if( antenna >= 0 )
        chainParts.push_back( &m.footprints[antenna] );

    chainParts.push_back( &fpOf( source ) );

    // ---- the antenna's kind: printed (its copper is the radiator) or a chip (the radiator is inside it)
    auto [bandFound, why] = bandOf( m, chainParts );
    std::pair<double, double> band = o.band1 > o.band0 && o.band0 > 0 ? std::make_pair( o.band0, o.band1 ) : bandFound;
    double fc = ( band.first + band.second ) / 2, lam = 299.792458 / ( fc / 1e9 );
    std::string kind;
    std::optional<BOX> antennaBox;
    std::vector<std::pair<int, RINGS>> antennaRings;   // copper layer index, rings
    const FOOTPRINT* antennaFp = nullptr;

    if( antenna >= 0 )
    {
        const PHYS_FP& A = m.footprints[antenna];

        // PHYSICS reads the footprints in the board's order
        int k = 0;

        for( FOOTPRINT* fp : aBoard->Footprints() )
        {
            if( k++ == antenna )
            {
                antennaFp = fp;
                break;
            }
        }

        int   err = pcbIUScale.mmToIU( MAXERR_MM100 / 1000.0 );
        RINGS polys;
        bool  customPad = false;

        for( int li = 0; li < NCU; li++ )
        {
            size_t before = polys.size();

            for( int p : A.pads )
            {
                if( m.pads[p].on[li] )
                {
                    const RINGS& rs = m.PadRings( p, li );
                    polys.insert( polys.end(), rs.begin(), rs.end() );
                }
            }

            if( antennaFp )
            {
                for( BOARD_ITEM* g : antennaFp->GraphicalItems() )
                {
                    if( ( g->Type() != PCB_SHAPE_T && g->Type() != PCB_TEXT_T ) || g->GetLayer() != m.copper[li].id )
                        continue;

                    SHAPE_POLY_SET buf;
                    g->TransformShapeToPolygon( buf, m.copper[li].id, 0, err, ERROR_INSIDE );
                    RINGS rs = outlinesOf( buf );
                    polys.insert( polys.end(), rs.begin(), rs.end() );
                }
            }

            if( polys.size() > before )
                antennaRings.push_back( { li, RINGS( polys.begin() + before, polys.end() ) } );
        }

        for( int p : A.pads )
        {
            if( m.pads[p].pad )
            {
                for( int li = 0; li < NCU; li++ )
                {
                    if( m.pads[p].on[li] && m.pads[p].pad->GetShape( m.copper[li].id ) == PAD_SHAPE::CUSTOM )
                        customPad = true;
                }
            }
        }

        if( !polys.empty() )
        {
            antennaBox = boxOfRings( polys );
        }
        else if( antennaFp )
        {
            BOX2I b = antennaFp->GetBoundingBox();
            antennaBox = BOX{ mmOf( b.GetLeft() ), mmOf( b.GetTop() ), mmOf( b.GetRight() ), mmOf( b.GetBottom() ) };
        }
        else
        {
            antennaBox = BOX{ A.x - 2, A.y - 2, A.x + 2, A.y + 2 };
        }

        size_t padCount = A.pads.size() + A.npth.size();
        double span = std::max( ( *antennaBox )[2] - ( *antennaBox )[0], ( *antennaBox )[3] - ( *antennaBox )[1] );
        bool   custom = customPad || polys.size() > padCount;
        kind = span >= lam * 0.08 && ( custom || padCount <= 3 )
                               && !Rx( A.lib + " " + A.value,
                                       R"(chip|ceramic|2450at|w3008|ant3216|aca-|a10194|aem|ant1608|2450an)" )
                       ? "printed"
                       : "chip";

        if( kind == "chip" )
        {
            notes.push_back( A.ref + " is a chip antenna: its radiator is inside the part, which the board's files do "
                             "not describe. Its feed pad gets a " + Js( o.z0 > 0 ? o.z0 : 50 ) + " ohm port instead, so "
                             "this checks the feed and the matching network the chip sees; tune the network with the "
                             "antenna maker's values or on a network analyser." );
        }
    }

    std::string mode = o.mode == "line" || ( o.mode != "antenna" && ( antenna < 0 || kind == "chip" || !o.load.empty() ) )
                               ? "line"
                               : "antenna";

    if( o.mode == "antenna" && antenna < 0 )
        throw ANALYSIS_ERROR( "There is no antenna on the board to simulate in antenna mode." );

    // the second port: the chip antenna's feed pad, the coax connector, or the far end of the chain
    if( mode == "line" && load < 0 )
    {
        if( antenna >= 0 )
        {
            for( int p : m.footprints[antenna].pads )
            {
                if( live( m.pads[p].net ) )
                {
                    load = p;
                    break;
                }
            }
        }

        if( load < 0 )
        {
            for( int p : chainPads() )
            {
                if( p != source && !seenParts.count( m.pads[p].fp ) )
                    load = p;
            }
        }

        if( load < 0 )
        {
            throw ANALYSIS_ERROR( "The feed " + bare( startNets[0] )
                                  + " has no far end to put the second port on. Pass load (REF.PAD)." );
        }
    }

    // ---- the region
    SHAPE_POLY_SET outlineSet;
    bool           hasOutline = !m.outline.empty();

    if( hasOutline )
    {
        const_cast<BOARD*>( aBoard )->GetBoardPolygonOutlines( outlineSet, false );
        outlineSet.Simplify();
        hasOutline = outlineSet.OutlineCount() > 0;
    }

    BOX boardBox = emptyBox();

    if( hasOutline )
    {
        BOX2I b = outlineSet.BBox();
        boardBox = { mmOf( b.GetLeft() ), mmOf( b.GetTop() ), mmOf( b.GetRight() ), mmOf( b.GetBottom() ) };
    }
    else
    {
        BOX2I b = aBoard->GetBoundingBox();
        boardBox = b.GetWidth() > 0 ? BOX{ mmOf( b.GetLeft() ), mmOf( b.GetTop() ), mmOf( b.GetRight() ), mmOf( b.GetBottom() ) }
                                    : BOX{ 0, 0, 50, 50 };
    }

    std::vector<int> chainTracks;

    for( size_t i = 0; i < m.tracks.size(); i++ )
    {
        if( !m.tracks[i].net.empty() && inChain.count( m.tracks[i].net ) )
            chainTracks.push_back( (int) i );
    }

    std::optional<BOX> focus = antennaBox;

    for( int ti : chainTracks )
    {
        const PHYS_TRACK& t = m.tracks[ti];
        joinBox( focus, { std::min( t.x1, t.x2 ), std::min( t.y1, t.y2 ), std::max( t.x1, t.x2 ), std::max( t.y1, t.y2 ) } );
    }

    for( int p : { source, load } )
    {
        if( p >= 0 )
            joinBox( focus, { m.pads[p].x - 1, m.pads[p].y - 1, m.pads[p].x + 1, m.pads[p].y + 1 } );
    }

    for( int f : parts )
    {
        for( int p : m.footprints[f].pads )
            joinBox( focus, { m.pads[p].x - 0.5, m.pads[p].y - 0.5, m.pads[p].x + 0.5, m.pads[p].y + 0.5 } );
    }

    double diag = std::hypot( boardBox[2] - boardBox[0], boardBox[3] - boardBox[1] );
    bool   whole = o.wholeBoard.value_or( false )
                 || ( o.wholeBoard.value_or( true ) && !o.margin && mode == "antenna" && diag <= std::max( 120.0, lam * 0.9 ) );
    double margin = o.margin ? std::max( 2.0, *o.margin ) : mode == "line" ? 5 : std::max( 15.0, lam / 6 );
    BOX    region = whole ? boardBox : grow( *focus, margin );
    region = { std::max( region[0], boardBox[0] ), std::max( region[1], boardBox[1] ), std::min( region[2], boardBox[2] ),
               std::min( region[3], boardBox[3] ) };

    if( !( region[2] > region[0] && region[3] > region[1] ) )
        throw ANALYSIS_ERROR( "The region to simulate is empty (is the feed on the board?)." );

    SHAPE_POLY_SET clip = hasOutline ? outlineSet : rectSet( boardBox );
    clip.BooleanIntersection( rectSet( region ) );

    // ---- copper, layer by layer
    EM_STACK stack = stackOf( m );

    if( stack.assumed )
    {
        notes.push_back( "The board has no physical stackup, so the usual one was assumed (" + stack.text
                         + "). Set it in Board Setup > Physical Stackup (or board.stackup()) for a true answer." );
    }

    json                copper = json::array();
    long                points = 0;
    std::vector<CU_SET> layerCu( NCU );

    for( int li = 0; li < NCU; li++ )
    {
        SHAPE_POLY_SET have = layerCopper( aBoard, m.copper[li].id, region );
        have.BooleanIntersection( clip );
        layerCu[li].s = have;
        layerCu[li].ready();

        SHAPE_POLY_SET fr = have;
        fr.Fracture();
        json polys = json::array();

        for( const RING& r0 : outlinesOf( fr ) )
        {
            RING r = simplify( r0, 0.01 );

            if( r.size() < 3 )
                continue;

            points += (long) r.size();
            json ring = json::array();

            for( const PT& q : r )
                ring.push_back( json::array( { r3( q.x ), r3( q.y ) } ) );

            polys.push_back( ring );
        }

        if( !polys.empty() )
            copper.push_back( { { "layer", m.copper[li].name }, { "polys", polys } } );
    }

    if( points > 350000 )
    {
        throw ANALYSIS_ERROR( "The region holds " + std::to_string( points ) + " copper outline points, too many to "
                              "mesh. Simulate a smaller region (margin, in mm round the antenna and feed)." );
    }

    // what a port returns its current through: ground pours first, else a supply plane
    std::vector<CU_SET> groundOn( NCU ), planeOn( NCU );
    auto isSupply = []( const std::string& n ) { return Rx( n, R"(^\/?(\+|V|3V|5V|1V|12V|VCC|VDD|VBAT|VSYS|VBUS))" ); };

    for( int li = 0; li < NCU; li++ )
    {
        groundOn[li].s = fillsOf( aBoard, m.copper[li].id, isGnd );
        groundOn[li].s.BooleanIntersection( clip );
        groundOn[li].ready();
        planeOn[li].s = fillsOf( aBoard, m.copper[li].id, isSupply );
        planeOn[li].s.BooleanIntersection( clip );
        planeOn[li].ready();
    }

    auto inRegion = [&]( double x, double y ) { return x >= region[0] && x <= region[2] && y >= region[1] && y <= region[3]; };

    // ---- vias and plated holes
    json vias = json::array();

    for( const PHYS_VIA& v : m.vias )
    {
        if( inRegion( v.x, v.y ) && v.layers.size() >= 2 )
        {
            vias.push_back( { { "x", r3( v.x ) }, { "y", r3( v.y ) }, { "d", r3( std::max( v.drill, 0.1 ) ) },
                              { "from", m.copper[v.layers.front()].name }, { "to", m.copper[v.layers.back()].name } } );
        }
    }

    for( const PHYS_FP& f : m.footprints )
    {
        for( int pi : f.pads )
        {
            const PHYS_PAD& p = m.pads[pi];

            if( p.thruHole && p.drill > 0 && inRegion( p.x, p.y ) )
            {
                vias.push_back( { { "x", r3( p.x ) }, { "y", r3( p.y ) }, { "d", r3( p.drill ) },
                                  { "from", m.copper.front().name }, { "to", m.copper.back().name } } );
            }
        }
    }

    std::map<int, double> zOf;   // copper index -> z

    for( int li = 0; li < NCU; li++ )
    {
        for( const auto& [name, z] : stack.layers )
        {
            if( name == m.copper[li].name )
                zOf[li] = z;
        }
    }

    std::vector<std::vector<double>> fine;
    std::vector<double>              linesX, linesY;
    auto boxVec = []( const BOX& b ) { return std::vector<double>{ b[0], b[1], b[2], b[3] }; };

    if( antennaBox )
        fine.push_back( boxVec( grow( *antennaBox, 1 ) ) );

    for( int ti : chainTracks )
    {
        const PHYS_TRACK& t = m.tracks[ti];
        fine.push_back( boxVec( grow( { std::min( t.x1, t.x2 ), std::min( t.y1, t.y2 ), std::max( t.x1, t.x2 ),
                                        std::max( t.y1, t.y2 ) },
                                      std::max( 1.0, t.w * 2 ) ) ) );

        if( !t.arc && std::abs( t.y1 - t.y2 ) < 1e-6 && std::abs( t.x2 - t.x1 ) > 1 )
        {
            linesY.push_back( r3( t.y1 - t.w / 2 ) );
            linesY.push_back( r3( t.y1 + t.w / 2 ) );
        }

        if( !t.arc && std::abs( t.x1 - t.x2 ) < 1e-6 && std::abs( t.y2 - t.y1 ) > 1 )
        {
            linesX.push_back( r3( t.x1 - t.w / 2 ) );
            linesX.push_back( r3( t.x1 + t.w / 2 ) );
        }

        bool          horiz = std::abs( t.y1 - t.y2 ) < 1e-6, vert = std::abs( t.x1 - t.x2 ) < 1e-6;
        const CU_SET& cu = layerCu[t.li];

        if( !t.arc && ( horiz || vert ) )
        {
            // a coplanar feed: the gap to the pour beside it gets mesh lines at both its edges
            for( double f : { 0.25, 0.5, 0.75 } )
            {
                double mx = t.x1 + ( t.x2 - t.x1 ) * f, my = t.y1 + ( t.y2 - t.y1 ) * f;

                for( int sg : { -1, 1 } )
                {
                    double e = ( horiz ? my : mx ) + sg * t.w / 2;
                    double d = 0.01;

                    while( d < 2 && !cu.in( horiz ? mx : e + sg * d, horiz ? e + sg * d : my ) )
                        d += 0.01;

                    if( d > 0.015 && d < 2 )
                        ( horiz ? linesY : linesX ).push_back( r3( e + sg * d ) );
                }
            }
        }
        else
        {
            // on a slant (or an arc): the cells round it must be smaller than the gap
            double len = std::hypot( t.x2 - t.x1, t.y2 - t.y1 );

            if( len == 0 )
                len = 1;

            double nx = -( t.y2 - t.y1 ) / len, ny = ( t.x2 - t.x1 ) / len, gap = INF;

            for( double f : { 0.2, 0.4, 0.6, 0.8 } )
            {
                double mx = t.x1 + ( t.x2 - t.x1 ) * f, my = t.y1 + ( t.y2 - t.y1 ) * f;

                for( int sg : { -1, 1 } )
                {
                    double off = t.w / 2 + ( t.arc ? 0.03 : 0 );
                    double ex = mx + sg * nx * off, ey = my + sg * ny * off;
                    double d = 0.01;

                    while( d < 1 && !cu.in( ex + sg * nx * d, ey + sg * ny * d ) )
                        d += 0.01;

                    if( d > 0.015 && d < 1 )
                        gap = std::min( gap, d );
                }
            }

            if( gap < 1 )
            {
                BOX b = grow( { std::min( t.x1, t.x2 ), std::min( t.y1, t.y2 ), std::max( t.x1, t.x2 ), std::max( t.y1, t.y2 ) },
                              t.w / 2 + gap + 0.1 );
                fine.push_back( { b[0], b[1], b[2], b[3], std::max( 0.03, gap / 1.6 ) } );
            }
        }
    }

    // ---- ports
    double z0 = o.z0 > 0 ? o.z0 : 50;

    auto padLayer = [&]( int p ) -> int
    {
        const PHYS_PAD& pd = m.pads[p];
        int             side = fpOf( p ).back ? NCU - 1 : 0;

        if( pd.on[side] )
            return side;

        for( int li = 0; li < NCU; li++ )
        {
            if( pd.on[li] )
                return li;
        }

        return side;
    };

    auto padBox = [&]( int p, int li ) -> std::optional<BOX>
    {
        const RINGS& rs = m.PadRings( p, li );
        BOX          b = boxOfRings( rs );
        return boxOk( b ) ? std::optional<BOX>( b ) : std::nullopt;
    };

    struct PORT
    {
        int         n;
        bool        excite;
        std::string dir;
        double      a[3], b[3];
        std::string label;
    };

    auto portAt = [&]( int pad, int n, bool excite ) -> PORT
    {
        const PHYS_PAD& P = m.pads[pad];
        int             layer = padLayer( pad );

        if( !zOf.count( layer ) )
            throw ANALYSIS_ERROR( padName( pad ) + " is on " + m.copper[layer].name + ", which is not in the stackup." );

        double z = zOf[layer];
        std::vector<int> order;

        for( int li = 0; li < NCU; li++ )
            order.push_back( li );

        if( m.copper[layer].name == "B.Cu" )
            std::reverse( order.begin(), order.end() );

        int from = (int) ( std::find( order.begin(), order.end(), layer ) - order.begin() );

        // the direction the feed leaves the pad
        const PHYS_TRACK* t = nullptr;

        for( int ti : chainTracks )
        {
            const PHYS_TRACK& q = m.tracks[ti];

            if( std::hypot( q.x1 - P.x, q.y1 - P.y ) < 1.5 || std::hypot( q.x2 - P.x, q.y2 - P.y ) < 1.5 )
            {
                t = &q;
                break;
            }
        }

        double awx = 1, awy = 0;

        if( t )
        {
            if( std::hypot( t->x1 - P.x, t->y1 - P.y ) < std::hypot( t->x2 - P.x, t->y2 - P.y ) )
            {
                awx = t->x2 - t->x1;
                awy = t->y2 - t->y1;
            }
            else
            {
                awx = t->x1 - t->x2;
                awy = t->y1 - t->y2;
            }
        }

        bool alongX = std::abs( awx ) >= std::abs( awy );
        BOX  pb = padBox( pad, layer ).value_or( BOX{ P.x - 0.2, P.y - 0.2, P.x + 0.2, P.y + 0.2 } );
        double across = std::min( t ? t->w : INF, alongX ? pb[3] - pb[1] : pb[2] - pb[0] );
        double half = std::max( 0.05, across / 2 );

        auto under = [&]( const std::vector<CU_SET>& planes )
        {
            // a through-hole pad's own copper on the far layers is its barrel, not a return
            for( int i = from + 1; i < (int) order.size(); i++ )
            {
                if( !P.on[order[i]] && planes[order[i]].in( P.x, P.y ) )
                    return i;
            }

            return -1;
        };

        int  ref = under( layerCu );
        bool isGround = ref >= 0 && groundOn[order[ref]].in( P.x, P.y );
        int  supply = ref >= 0 && !isGround ? ref : -1;

        if( supply >= 0 )
        {
            notes.push_back( padName( pad ) + "'s port returns through the copper on " + m.copper[order[ref]].name
                             + " under it, "
                             + ( planeOn[order[ref]].in( P.x, P.y )
                                         ? "a supply plane (at RF a well decoupled plane is a return like ground)"
                                         : "which is not ground: the feed sees that net as its reference, so put "
                                           "ground under an RF pad" )
                             + "." );
        }

        if( ref >= 0 )
        {
            double zr = zOf[order[ref]];
            PORT   pt{ n, excite, "z", {}, {}, "" };

            if( alongX )
            {
                pt.a[0] = r3( P.x ); pt.a[1] = r3( P.y - half ); pt.a[2] = zr;
                pt.b[0] = r3( P.x ); pt.b[1] = r3( P.y + half ); pt.b[2] = z;
            }
            else
            {
                pt.a[0] = r3( P.x - half ); pt.a[1] = r3( P.y ); pt.a[2] = zr;
                pt.b[0] = r3( P.x + half ); pt.b[1] = r3( P.y ); pt.b[2] = z;
            }

            pt.label = padName( pad ) + " on " + m.copper[layer].name + " to " + ( supply >= 0 ? "the plane" : "ground" )
                       + " on " + m.copper[order[ref]].name;
            return pt;
        }

        // no plane under it: the port moves back along the feed to where ground starts under it
        {
            auto lower = [&]( double x, double y )
            {
                for( int i = from + 1; i < (int) order.size(); i++ )
                {
                    if( groundOn[order[i]].in( x, y ) )
                        return i;
                }

                return -1;
            };

            struct AT
            {
                double x, y;
                const PHYS_TRACK* t;
                int    i;
                double d;
            };
            std::optional<AT> at;

            for( int ti : chainTracks )
            {
                const PHYS_TRACK& q = m.tracks[ti];

                if( q.arc || q.li != layer )
                    continue;

                bool   nearStart = std::hypot( q.x1 - P.x, q.y1 - P.y ) <= std::hypot( q.x2 - P.x, q.y2 - P.y );
                double sx = nearStart ? q.x1 : q.x2, sy = nearStart ? q.y1 : q.y2;
                double ex = nearStart ? q.x2 : q.x1, ey = nearStart ? q.y2 : q.y1;
                double len = std::hypot( ex - sx, ey - sy );

                for( double k = 0; k <= len; k += 0.05 )
                {
                    double x = sx + ( ex - sx ) * k / len, y = sy + ( ey - sy ) * k / len;
                    int    i = lower( x, y );
                    double d = std::hypot( x - P.x, y - P.y );

                    if( i >= 0 )
                    {
                        if( !at || d < at->d )
                            at = AT{ x, y, &q, i, d };

                        break;
                    }
                }
            }

            if( at && at->d < 15 )
            {
                bool   ax = std::abs( at->t->x2 - at->t->x1 ) >= std::abs( at->t->y2 - at->t->y1 );
                double h = std::max( 0.05, at->t->w / 2 );
                double zr = zOf[order[at->i]];
                double sgn = ( at->t->x2 - at->t->x1 ) > 0 ? 1 : ( at->t->x2 - at->t->x1 ) < 0 ? -1 : 0;
                double px = r3( at->x + ( ax ? 0.05 : 0 ) * sgn ), py = r3( at->y );
                PORT   pt{ n, excite, "z", {}, {}, "" };

                if( ax )
                {
                    pt.a[0] = px; pt.a[1] = r3( py - h ); pt.a[2] = zr;
                    pt.b[0] = px; pt.b[1] = r3( py + h ); pt.b[2] = z;
                }
                else
                {
                    pt.a[0] = r3( px - h ); pt.a[1] = r3( py ); pt.a[2] = r3( zr );
                    pt.b[0] = r3( px + h ); pt.b[1] = py; pt.b[2] = z;
                }

                notes.push_back( "No ground lies under " + padName( pad ) + ", so its port sits " + Js( r3( at->d ) )
                                 + " mm from it on the feed, where ground starts under the track; the feed past it is "
                                   "left to the antenna." );
                pt.label = "the feed " + Js( r3( at->d ) ) + " mm from " + padName( pad ) + ", to ground on "
                           + m.copper[order[at->i]].name;
                return pt;
            }
        }

        // else across the gap to the ground pour beside the pad on its own layer
        const CU_SET& g = groundOn[layer];
        const CU_SET& own = layerCu[layer];
        struct BEST
        {
            double d;
            char   ax;
            int    s;
        };
        std::optional<BEST> best;

        for( auto [dx, dy, ax] : { std::make_tuple( 1, 0, 'x' ), std::make_tuple( -1, 0, 'x' ),
                                   std::make_tuple( 0, 1, 'y' ), std::make_tuple( 0, -1, 'y' ) } )
        {
            double edge = dx > 0 ? pb[2] : dx < 0 ? pb[0] : dy > 0 ? pb[3] : pb[1];

            for( double d = 0.05; d < 3; d += 0.05 )
            {
                double x = dx ? edge + dx * d : P.x, y = dy ? edge + dy * d : P.y;

                if( g.in( x, y ) )
                {
                    if( !best || d < best->d )
                        best = BEST{ d, ax, dx ? dx : dy };

                    break;
                }

                if( d > 0.1 && own.in( x, y ) )
                    break;
            }
        }

        if( best )
        {
            double edge = best->ax == 'x' ? ( best->s > 0 ? pb[2] : pb[0] ) : ( best->s > 0 ? pb[3] : pb[1] );
            PORT   pt{ n, excite, std::string( 1, best->ax ), {}, {}, "" };

            if( best->ax == 'x' )
            {
                pt.a[0] = r3( edge ); pt.a[1] = r3( P.y ); pt.a[2] = z;
                pt.b[0] = r3( edge + best->s * best->d ); pt.b[1] = r3( P.y ); pt.b[2] = z;
            }
            else
            {
                pt.a[0] = r3( P.x ); pt.a[1] = r3( edge ); pt.a[2] = z;
                pt.b[0] = r3( P.x ); pt.b[1] = r3( edge + best->s * best->d ); pt.b[2] = z;
            }

            notes.push_back( "No ground plane lies under " + padName( pad ) + ", so its port runs across the "
                             + Js( r3( best->d ) ) + " mm gap to the ground pour beside it." );
            pt.label = padName( pad ) + " to the ground beside it on " + m.copper[layer].name;
            return pt;
        }

        throw ANALYSIS_ERROR( "There is no ground under or beside " + padName( pad ) + " (on any layer below it, or "
                              "within 3 mm on " + m.copper[layer].name + ") to return the port's current. Pour ground "
                              "there first (board.finish() does)." );
    };

    std::vector<PORT> ports{ portAt( source, 1, true ) };

    if( mode == "line" && load >= 0 )
        ports.push_back( portAt( load, 2, false ) );

    // the pads the feed meets: mesh lines at their edges and at the edges of the gaps round them
    bool             loadOnPad = ports.size() > 1 && ports[1].label.rfind( "the feed", 0 ) != 0;
    std::vector<int> meetPads{ source };

    if( loadOnPad )
        meetPads.push_back( load );

    for( int f : parts )
    {
        for( int p : m.footprints[f].pads )
            meetPads.push_back( p );
    }

    for( int pad : meetPads )
    {
        int                 layer = padLayer( pad );
        std::optional<BOX>  pbo = padBox( pad, layer );

        if( !pbo )
            continue;

        BOX           pb = *pbo;
        const CU_SET& cu = layerCu[layer];
        linesX.push_back( r3( pb[0] ) );
        linesX.push_back( r3( pb[2] ) );
        linesY.push_back( r3( pb[1] ) );
        linesY.push_back( r3( pb[3] ) );
        double gap = INF;
        double cx = ( pb[0] + pb[2] ) / 2, cy = ( pb[1] + pb[3] ) / 2;

        for( const RING& ring : m.PadRings( pad, layer ) )
        {
            for( size_t i = 0; i < ring.size(); i++ )
            {
                PT     p1 = ring[i], p2 = ring[( i + 1 ) % ring.size()];
                double len = std::hypot( p2.x - p1.x, p2.y - p1.y );

                if( len < 1e-6 )
                    continue;

                for( double k = 0.5; k * 0.05 < len; k++ )
                {
                    double x = p1.x + ( p2.x - p1.x ) * k * 0.05 / len, y = p1.y + ( p2.y - p1.y ) * k * 0.05 / len;
                    double nx = -( p2.y - p1.y ) / len, ny = ( p2.x - p1.x ) / len;

                    if( nx * ( x - cx ) + ny * ( y - cy ) < 0 )
                    {
                        nx = -nx;
                        ny = -ny;
                    }

                    if( cu.in( x + nx * 0.015, y + ny * 0.015 ) )
                        continue;

                    double d = 0.02;

                    while( d < 0.6 && !cu.in( x + nx * d, y + ny * d ) )
                        d += 0.01;

                    if( d < 0.6 )
                        gap = std::min( gap, d );
                }
            }
        }

        if( gap < 0.6 )
            fine.push_back( { pb[0] - 0.6, pb[1] - 0.6, pb[2] + 0.6, pb[3] + 0.6, std::max( 0.03, gap / 1.6 ) } );

        const PHYS_PAD& P = m.pads[pad];

        for( auto [dx, dy] : { std::make_pair( 1, 0 ), std::make_pair( -1, 0 ), std::make_pair( 0, 1 ), std::make_pair( 0, -1 ) } )
        {
            double edge = dx > 0 ? pb[2] : dx < 0 ? pb[0] : dy > 0 ? pb[3] : pb[1];

            for( double d = 0.01; d < 1.5; d += 0.01 )
            {
                double x = dx ? edge + dx * d : P.x, y = dy ? edge + dy * d : P.y;

                if( cu.in( x, y ) )
                {
                    if( d > 0.015 )
                        ( dx ? linesX : linesY ).push_back( r3( edge + ( dx ? dx : dy ) * d ) );

                    break;
                }
            }
        }
    }

    // the antenna's own gaps (its shorting leg to the ground pour, its arms to each other)
    for( const auto& [li, rings] : antennaRings )
    {
        const CU_SET& cu = layerCu[li];
        double        gap = INF;

        for( const RING& ring : rings )
        {
            for( size_t i = 0; i < ring.size(); i++ )
            {
                PT     p1 = ring[i], p2 = ring[( i + 1 ) % ring.size()];
                double len = std::hypot( p2.x - p1.x, p2.y - p1.y );

                if( len < 1e-6 )
                    continue;

                for( double k = 0.5; k * 0.1 < len; k++ )
                {
                    double x = p1.x + ( p2.x - p1.x ) * k * 0.1 / len, y = p1.y + ( p2.y - p1.y ) * k * 0.1 / len;

                    for( int sg : { -1, 1 } )
                    {
                        double nx = -sg * ( p2.y - p1.y ) / len, ny = sg * ( p2.x - p1.x ) / len;

                        if( cu.in( x + nx * 0.015, y + ny * 0.015 ) )
                            continue;

                        double d = 0.02;

                        while( d < 0.6 && !cu.in( x + nx * d, y + ny * d ) )
                            d += 0.01;

                        if( d < 0.6 )
                            gap = std::min( gap, d );
                    }
                }
            }
        }

        if( gap < 0.6 && antennaBox )
        {
            const BOX& b = *antennaBox;
            fine.push_back( { b[0] - 1, b[1] - 1, b[2] + 1, b[3] + 1, std::max( 0.03, gap / 1.6 ) } );
        }
    }

    // ---- the chain's two-pin parts as lumped elements between their pads
    json                     lumped = json::array();
    std::vector<std::string> partNames;

    auto kindOf = []( const std::string& ref ) -> char
    {
        return Rx( ref, "^C" ) ? 'C' : Rx( ref, "^L" ) ? 'L' : 'R';
    };

    for( int fi : parts )
    {
        const PHYS_FP&   f = m.footprints[fi];
        std::vector<int> pads;

        for( int p : f.pads )
        {
            if( !m.pads[p].number.empty() )
                pads.push_back( p );
        }

        if( pads.size() != 2 )
            continue;

        char   k = kindOf( f.ref );
        int    layer = padLayer( pads[0] );
        double z = zOf.count( layer ) ? zOf[layer] : 0;
        const PHYS_PAD &p = m.pads[pads[0]], &q = m.pads[pads[1]];
        double dx = q.x - p.x, dy = q.y - p.y;
        bool   alongX = std::abs( dx ) >= std::abs( dy );
        BOX    bp = padBox( pads[0], layer ).value_or( emptyBox() ), bq = padBox( pads[1], layer ).value_or( emptyBox() );
        double in0, in1;

        if( alongX )
        {
            in0 = dx > 0 ? bp[2] : bq[2];
            in1 = dx > 0 ? bq[0] : bp[0];
        }
        else
        {
            in0 = dy > 0 ? bp[3] : bq[3];
            in1 = dy > 0 ? bq[1] : bp[1];
        }

        double w = std::min( alongX ? bp[3] - bp[1] : bp[2] - bp[0], alongX ? bq[3] - bq[1] : bq[2] - bq[0] ) / 2;
        double cx = ( p.x + q.x ) / 2, cy = ( p.y + q.y ) / 2;
        double lo = std::min( in0, in1 ), hi = std::max( in0, in1 );
        json   a = alongX ? pt3( lo, cy - w, z ) : pt3( cx - w, lo, z );
        json   b = alongX ? pt3( hi, cy + w, z ) : pt3( cx + w, hi, z );

        if( Rx( f.ref, "^(FB)" ) )
        {
            notes.push_back( f.ref + " (a ferrite bead) is left open: its impedance at RF is not in its value." );
            continue;
        }

        if( f.dnp )
        {
            partNames.push_back( f.ref + " not fitted (open)" );
            continue;
        }

        std::optional<double> v = Rx( f.ref, "^(JP|SJ|NT)" ) ? std::optional<double>( 0 ) : ParseValue( f.value, k );

        if( !v )
        {
            notes.push_back( f.ref + "'s value \"" + f.value + "\" could not be read, so it is left open." );
            partNames.push_back( f.ref + " open" );
            continue;
        }

        json e = { { "ref", f.ref }, { "dir", alongX ? "x" : "y" }, { "start", a }, { "stop", b } };

        if( k == 'R' && *v < 0.5 )
        {
            e["short"] = true;
            e["value"] = f.value;
            lumped.push_back( e );
            partNames.push_back( f.ref + " " + f.value + " (link)" );
            continue;
        }

        e[std::string( 1, k )] = *v;
        e["value"] = f.value;
        lumped.push_back( e );
        partNames.push_back( f.ref + " " + f.value );
    }

    // ---- line mode: the feed as a cascade
    auto padTol = [&]( int pd )
    {
        BOX b = padBox( pd, padLayer( pd ) ).value_or( BOX{ 0, 0, 0, 0 } );
        return std::max( 0.1, std::hypot( b[2] - b[0], b[3] - b[1] ) / 2 + 0.02 );
    };

    auto near_ = []( double ax, double ay, double bx, double by, double tol ) { return std::hypot( ax - bx, ay - by ) <= tol; };

    auto feedCircuit = [&]() -> std::optional<FEED_CIRCUIT>
    {
        std::vector<std::string>  cn;
        std::vector<FEED_ELEMENT> els;
        const PORT*               port2 = ports.size() > 1 ? &ports[1] : nullptr;
        std::optional<PT>         stopAt;

        if( port2 )
            stopAt = PT{ ( port2->a[0] + port2->b[0] ) / 2, ( port2->a[1] + port2->b[1] ) / 2 };

        std::set<int> usedTracks, usedVias, usedParts;

        auto dielBelow = [&]( int li )
        {
            double                     z = zOf[li];
            std::vector<EM_STACK::D>   ds;

            for( const auto& d : stack.diel )
            {
                if( d.z1 <= z + 1e-6 )
                    ds.push_back( d );
            }

            std::stable_sort( ds.begin(), ds.end(), []( const auto& a, const auto& b ) { return b.z1 < a.z1; } );
            return ds;
        };

        struct SEC
        {
            std::optional<FEED_SECTION> sec;
            double                      er, tand, h;
            std::string                 note;
        };

        auto section = [&]( const PHYS_TRACK& t ) -> SEC
        {
            double mx = ( t.x1 + t.x2 ) / 2, my = ( t.y1 + t.y2 ) / 2;
            auto   ds = dielBelow( t.li );

            if( t.li != 0 )
            {
                return { std::nullopt, ds.empty() ? 4.5 : ds[0].er, ds.empty() ? 0.02 : ds[0].tand,
                         ds.empty() ? 0.2 : ds[0].z1 - ds[0].z0,
                         "a track on " + m.copper[t.li].name + " is taken as a microstrip over the next layer (closed form)" };
            }

            std::vector<int> order;

            for( int li = t.li + 1; li < NCU; li++ )
                order.push_back( li );

            int ref = -1;

            for( size_t i = 0; i < order.size(); i++ )
            {
                if( layerCu[order[i]].in( mx, my ) )
                {
                    ref = (int) i;
                    break;
                }
            }

            if( ref < 0 )
                return { std::nullopt, 4.5, 0.02, 0, "no copper under the track" };

            double len = std::hypot( t.x2 - t.x1, t.y2 - t.y1 );

            if( len == 0 )
                len = 1;

            double nx = -( t.y2 - t.y1 ) / len, ny = ( t.x2 - t.x1 ) / len;

            auto probe = [&]( const CU_SET& cu, double from, double max )
            {
                double best = INF;

                for( double f : { 0.3, 0.5, 0.7 } )
                {
                    double px = t.x1 + ( t.x2 - t.x1 ) * f, py = t.y1 + ( t.y2 - t.y1 ) * f;

                    for( int sg : { -1, 1 } )
                    {
                        double d = 0.01;

                        while( d < max && !cu.in( px + sg * nx * ( from + d ), py + sg * ny * ( from + d ) ) )
                            d += 0.01;

                        best = std::min( best, d );
                    }
                }

                return best;
            };

            double gap = probe( layerCu[t.li], t.w / 2, 1.5 );
            double voidHalf = 0;

            for( int i = 0; i < ref; i++ )
                voidHalf = std::max( voidHalf, probe( layerCu[order[i]], 0, 3 ) );

            FEED_SECTION s;
            double       h = 0, erSum = 0, tdSum = 0;

            for( int i = 0; i <= ref && i < (int) ds.size(); i++ )
            {
                double th = ds[i].z1 - ds[i].z0;
                s.dielectrics.push_back( { th, ds[i].er } );
                h += th;
                erSum += th * ds[i].er;
                tdSum += th * ds[i].tand;
            }

            s.w = t.w;
            s.t = 0.035;
            s.gap = gap < 1.5 ? gap : 0;
            s.voidHalf = ref > 0 ? voidHalf : 0;
            s.reference = ref;
            double hh = h ? h : 1;
            return { s, erSum / hh, tdSum / hh, h, "" };
        };

        auto viaL = []( double h, double d ) { return 0.2 * h * ( std::log( ( 4 * h ) / std::max( d, 0.05 ) ) + 1 ) * 1e-9; };

        auto partEl = [&]( const PHYS_FP& f, FEED_ELEMENT::KIND kind )
        {
            FEED_ELEMENT e;
            e.kind = kind;
            e.ref = f.ref;
            char k = kindOf( f.ref );

            if( f.dnp || Rx( f.ref, "^FB" ) )
            {
                e.open = true;
                return e;
            }

            std::optional<double> v = Rx( f.ref, "^(JP|SJ|NT)" ) ? std::optional<double>( 0 ) : ParseValue( f.value, k );

            if( !v )
            {
                e.open = true;
                return e;
            }

            if( k == 'R' && *v < 0.5 )
            {
                e.isShort = true;
                return e;
            }

            ( k == 'C' ? e.C : k == 'L' ? e.L : e.R ) = *v;
            return e;
        };

        std::string net = m.pads[source].net;
        double      x = m.pads[source].x, y = m.pads[source].y, tol = padTol( source );
        int         layer = padLayer( source );
        cn.push_back( net );

        auto shuntsAt = [&]( double px, double py )
        {
            for( int fi : parts )
            {
                if( usedParts.count( fi ) )
                    continue;

                std::vector<int> pads;

                for( int p : m.footprints[fi].pads )
                {
                    if( !m.pads[p].number.empty() )
                        pads.push_back( p );
                }

                if( pads.size() != 2 )
                    continue;

                int on = -1;

                for( int q : pads )
                {
                    if( m.pads[q].net == net && near_( m.pads[q].x, m.pads[q].y, px, py, padTol( q ) + 0.3 ) )
                    {
                        on = q;
                        break;
                    }
                }

                if( on < 0 )
                    continue;

                int other = pads[0] == on ? pads[1] : pads[0];

                if( isGnd( m.pads[other].net ) )
                {
                    usedParts.insert( fi );
                    els.push_back( partEl( m.footprints[fi], FEED_ELEMENT::SHUNT ) );
                }
            }
        };

        auto done = [&]() -> FEED_CIRCUIT
        {
            double past = stopAt && load >= 0 ? std::hypot( stopAt->x - m.pads[load].x, stopAt->y - m.pads[load].y ) + 0.3 : -1;
            bool   branch = false;

            for( int ti : chainTracks )
            {
                const PHYS_TRACK& q = m.tracks[ti];

                if( usedTracks.count( ti ) || std::find( cn.begin(), cn.end(), q.net ) == cn.end() )
                    continue;

                if( load >= 0
                    && std::min( std::hypot( q.x1 - m.pads[load].x, q.y1 - m.pads[load].y ),
                                 std::hypot( q.x2 - m.pads[load].x, q.y2 - m.pads[load].y ) )
                               < past )
                    continue;

                if( !stopAt
                    || std::min( std::hypot( q.x1 - stopAt->x, q.y1 - stopAt->y ), std::hypot( q.x2 - stopAt->x, q.y2 - stopAt->y ) ) > 0.1 )
                    branch = true;
            }

            FEED_CIRCUIT c;
            c.elements = els;
            c.z0 = z0;
            c.ends[0] = ports[0].label;
            c.ends[1] = ports.size() > 1 ? ports[1].label : "the load";

            if( branch )
            {
                c.notes.push_back( "Copper on the feed's nets off the path from port to port (a branch or a stub) is "
                                   "not in the line model; the 3D solve includes it." );
            }

            return c;
        };

        for( int guard = 0; guard < 400; guard++ )
        {
            shuntsAt( x, y );

            if( stopAt && near_( x, y, stopAt->x, stopAt->y, 0.06 ) )
                return done();

            // a track leaving here
            int ti = -1;

            for( int k : chainTracks )
            {
                const PHYS_TRACK& q = m.tracks[k];

                if( !usedTracks.count( k ) && q.net == net && q.li == layer
                    && ( near_( q.x1, q.y1, x, y, tol ) || near_( q.x2, q.y2, x, y, tol ) ) )
                {
                    ti = k;
                    break;
                }
            }

            if( ti >= 0 )
            {
                const PHYS_TRACK& t = m.tracks[ti];
                usedTracks.insert( ti );
                bool   fwd = near_( t.x1, t.y1, x, y, tol );
                double ex = fwd ? t.x2 : t.x1, ey = fwd ? t.y2 : t.y1, sx = fwd ? t.x1 : t.x2, sy = fwd ? t.y1 : t.y2;
                double len = t.arc ? t.r * std::abs( t.sweep ) : std::hypot( ex - sx, ey - sy );
                double endX = ex, endY = ey;
                bool   stop = false;

                if( stopAt && !t.arc )
                {
                    double L = std::hypot( ex - sx, ey - sy );

                    if( L == 0 )
                        L = 1;

                    double u = ( ( stopAt->x - sx ) * ( ex - sx ) + ( stopAt->y - sy ) * ( ey - sy ) ) / ( L * L );
                    double qx = sx + ( ex - sx ) * u, qy = sy + ( ey - sy ) * u;

                    if( u >= -0.01 && u <= 1.01 && std::hypot( qx - stopAt->x, qy - stopAt->y ) < 0.05 )
                    {
                        len = std::max( 0.0, u ) * L;
                        endX = qx;
                        endY = qy;
                        stop = true;
                    }
                }

                SEC sc = section( t );

                if( len > 1e-4 )
                {
                    FEED_ELEMENT e;
                    e.kind = FEED_ELEMENT::LINE;
                    e.len = len;
                    e.w = t.w;
                    e.layer = m.copper[t.li].name;
                    e.section = sc.sec;
                    e.er = sc.er;
                    e.tand = sc.tand;
                    e.h = sc.h;
                    e.note = sc.note;
                    els.push_back( e );
                }

                x = endX;
                y = endY;
                tol = std::max( 0.02, t.w / 2 );

                if( stop )
                    return done();

                continue;
            }

            // a via here: change layer
            int vi = -1;

            for( size_t k = 0; k < m.vias.size(); k++ )
            {
                const PHYS_VIA& q = m.vias[k];

                if( q.net == net && near_( q.x, q.y, x, y, std::max( tol, q.size / 2 ) ) && !usedVias.count( (int) k ) )
                {
                    vi = (int) k;
                    break;
                }
            }

            if( vi >= 0 )
            {
                const PHYS_VIA& v = m.vias[vi];
                usedVias.insert( vi );
                int next = -1;

                for( int k : chainTracks )
                {
                    const PHYS_TRACK& q = m.tracks[k];

                    if( !usedTracks.count( k ) && q.net == net && q.li != layer
                        && ( near_( q.x1, q.y1, v.x, v.y, v.size / 2 + 0.02 ) || near_( q.x2, q.y2, v.x, v.y, v.size / 2 + 0.02 ) ) )
                    {
                        next = k;
                        break;
                    }
                }

                if( next >= 0 )
                {
                    int          nl = m.tracks[next].li;
                    double       h = std::abs( ( zOf.count( layer ) ? zOf[layer] : 0 ) - ( zOf.count( nl ) ? zOf[nl] : 0 ) );
                    FEED_ELEMENT e;
                    e.kind = FEED_ELEMENT::VIA;
                    e.viaL = viaL( h, v.drill );
                    e.at = m.copper[layer].name + " to " + m.copper[nl].name;
                    els.push_back( e );
                    layer = nl;
                    x = v.x;
                    y = v.y;
                    tol = v.size / 2 + 0.02;
                    continue;
                }
            }

            // a pad here: the load, or a series part to jump across
            if( load >= 0 && m.pads[load].net == net && near_( m.pads[load].x, m.pads[load].y, x, y, padTol( load ) ) )
                return done();

            int sp = -1;

            for( int fi : parts )
            {
                if( usedParts.count( fi ) )
                    continue;

                const PHYS_FP& f = m.footprints[fi];
                bool           touches = false, allLive = true;
                int            numbered = 0;

                for( int q : f.pads )
                {
                    if( m.pads[q].net == net && near_( m.pads[q].x, m.pads[q].y, x, y, padTol( q ) + 0.05 ) )
                        touches = true;

                    if( !m.pads[q].number.empty() )
                    {
                        numbered++;

                        if( !live( m.pads[q].net ) )
                            allLive = false;
                    }
                }

                if( touches && numbered == 2 && allLive )
                {
                    sp = fi;
                    break;
                }
            }

            if( sp >= 0 )
            {
                usedParts.insert( sp );
                int a = -1, b = -1;

                for( int q : m.footprints[sp].pads )
                {
                    if( a < 0 && m.pads[q].net == net )
                        a = q;
                }

                for( int q : m.footprints[sp].pads )
                {
                    if( q != a && !m.pads[q].number.empty() )
                    {
                        b = q;
                        break;
                    }
                }

                els.push_back( partEl( m.footprints[sp], FEED_ELEMENT::SERIES ) );
                net = m.pads[b].net;
                x = m.pads[b].x;
                y = m.pads[b].y;
                tol = padTol( b );
                layer = padLayer( b );
                cn.push_back( net );
                continue;
            }

            return std::nullopt;   // the feed does not continue where it was followed
        }

        return std::nullopt;
    };

    if( mode == "line" )
        plan.circuit = feedCircuit();

    double fmin = o.fmin > 0 ? o.fmin : band.first * 0.6;
    double fmax = o.fmax > fmin ? o.fmax : band.second * 1.4;

    json outline = json::array();
    {
        SHAPE_POLY_SET fr = clip;
        fr.Fracture();

        for( const RING& r0 : outlinesOf( fr ) )
        {
            json ring = json::array();

            for( const PT& q : simplify( r0, 0.01 ) )
                ring.push_back( json::array( { r3( q.x ), r3( q.y ) } ) );

            outline.push_back( ring );
        }
    }

    std::string title = antenna >= 0 ? m.footprints[antenna].ref + " fed from " + padName( source )
                                     : bare( startNets[0] ) + " from " + padName( source )
                                               + ( load >= 0 ? " to " + padName( load ) : std::string() );

    json layersJ = json::array(), dielJ = json::array();

    for( const auto& [name, z] : stack.layers )
        layersJ.push_back( { { "name", name }, { "z", z } } );

    for( const auto& d : stack.diel )
        dielJ.push_back( { { "z0", d.z0 }, { "z1", d.z1 }, { "er", d.er }, { "tand", d.tand }, { "name", d.name } } );

    json portsJ = json::array();

    for( const PORT& p : ports )
    {
        portsJ.push_back( { { "n", p.n },
                            { "R", z0 },
                            { "excite", p.excite },
                            { "dir", p.dir },
                            { "start", { p.a[0], p.a[1], p.a[2] } },
                            { "stop", { p.b[0], p.b[1], p.b[2] } },
                            { "label", p.label } } );
    }

    json fineJ = json::array();

    for( const auto& b : fine )
    {
        json one = json::array();

        for( double v : b )
            one.push_back( r3( v ) );

        fineJ.push_back( one );
    }

    json model = { { "version", 1 },
                   { "title", title },
                   { "mode", mode },
                   { "quality", o.quality.empty() ? "normal" : o.quality },
                   { "fmin", fmin },
                   { "fmax", fmax },
                   { "band", { band.first, band.second } },
                   { "z0", z0 },
                   { "farfield", o.farfield.value_or( true ) && mode == "antenna" },
                   { "points", 401 },
                   { "region", { r3( region[0] ), r3( region[1] ), r3( region[2] ), r3( region[3] ) } },
                   { "outline", outline },
                   { "layers", layersJ },
                   { "dielectrics", dielJ },
                   { "copper", copper },
                   { "vias", vias },
                   { "ports", portsJ },
                   { "lumped", lumped },
                   { "fine", fineJ },
                   { "lines", { { "x", linesX }, { "y", linesY } } } };

    if( mode == "line" && !whole )
        model["air"] = 5;

    if( mode == "line" && o.quality != "fine" )
        model["end_db"] = 30;

    if( o.band1 <= o.band0 || o.band0 <= 0 )
    {
        notes.push_back( "The band is " + fixed( band.first / 1e9, 3 ) + " to " + fixed( band.second / 1e9, 3 )
                         + " GHz, from " + why + "." );
    }

    json chainJ = json::array(), layersUsed = json::array();

    for( const std::string& n : chain )
        chainJ.push_back( bare( n ) );

    for( const auto& c : copper )
        layersUsed.push_back( c["layer"] );

    json what = { { "mode", mode },
                  { "source", padName( source ) },
                  { "chain_nets", chainJ },
                  { "parts", partNames },
                  { "band_ghz", { band.first / 1e9, band.second / 1e9 } },
                  { "region_mm", { r3( region[2] - region[0] ), r3( region[3] - region[1] ) } },
                  { "whole_board", whole },
                  { "layers", layersUsed },
                  { "points", points },
                  { "stackup", stack.text } };

    if( antenna >= 0 )
    {
        what["antenna"] = m.footprints[antenna].ref;
        what["antenna_kind"] = kind;
    }

    if( load >= 0 )
        what["load"] = padName( load );

    plan.model = model;
    plan.what = what;
    plan.notes = notes;
    return plan;
}

} // namespace ANALYSIS
