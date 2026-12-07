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

#include "printed.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <limits>

#include <board.h>
#include <lset.h>
#include <pcb_shape.h>
#include <pcb_track.h>
#include <zone.h>

namespace ANALYSIS
{

namespace
{

struct P2
{
    double x = 0, y = 0;
};

struct TRACE
{
    std::string id;
    P2          a, b;
    double      w = 0.2;
    std::string layer, net;
};

double mm( int v )
{
    return v / 1e6;
}

P2 pt( const VECTOR2I& v )
{
    return { mm( v.x ), mm( v.y ) };
}

std::string layerName( PCB_LAYER_ID aLayer )
{
    return LSET::Name( aLayer ).ToStdString();
}


/// Copper tracks, arcs (start to end) and graphic copper lines, in the order the board file lists them.
std::vector<TRACE> traces( const BOARD* aBoard )
{
    std::vector<TRACE> out;

    for( const BOARD_ITEM* d : aBoard->Drawings() )
    {
        const PCB_SHAPE* s = dynamic_cast<const PCB_SHAPE*>( d );

        if( !s || s->GetShape() != SHAPE_T::SEGMENT || !IsCopperLayer( s->GetLayer() ) )
            continue;

        out.push_back( { s->m_Uuid.AsStdString(), pt( s->GetStart() ), pt( s->GetEnd() ), mm( s->GetWidth() ),
                         layerName( s->GetLayer() ), s->GetNetname().ToStdString() } );
    }

    for( const PCB_TRACK* t : aBoard->Tracks() )
    {
        if( t->Type() == PCB_VIA_T || !IsCopperLayer( t->GetLayer() ) )
            continue;

        out.push_back( { t->m_Uuid.AsStdString(), pt( t->GetStart() ), pt( t->GetEnd() ), mm( t->GetWidth() ),
                         layerName( t->GetLayer() ), t->GetNetname().ToStdString() } );
    }

    return out;
}


bool intersect( const P2& a, const P2& b, const P2& c, const P2& d, P2& aOut )
{
    double rx = b.x - a.x, ry = b.y - a.y, sx = d.x - c.x, sy = d.y - c.y, den = rx * sy - ry * sx;

    if( std::abs( den ) < 1e-12 )
        return false;

    double t = ( ( c.x - a.x ) * sy - ( c.y - a.y ) * sx ) / den;
    double u = ( ( c.x - a.x ) * ry - ( c.y - a.y ) * rx ) / den;

    if( t < 0 || t > 1 || u < 0 || u > 1 )
        return false;

    aOut = { a.x + t * rx, a.y + t * ry };
    return true;
}


/// The filled outlines on a layer: graphic rectangles, polygons and circles that are filled, and zones.
std::vector<std::vector<P2>> dielectricPolys( const BOARD* aBoard, const std::string& aLayer )
{
    std::vector<std::vector<P2>> out;
    PCB_LAYER_ID                 layer = aBoard->GetLayerID( wxString::FromUTF8( aLayer ) );

    if( layer == UNDEFINED_LAYER )
        return out;

    for( const BOARD_ITEM* d : aBoard->Drawings() )
    {
        const PCB_SHAPE* s = dynamic_cast<const PCB_SHAPE*>( d );

        if( !s || s->GetLayer() != layer || s->GetFillMode() != FILL_T::FILLED_SHAPE )
            continue;

        if( s->GetShape() == SHAPE_T::RECTANGLE )
        {
            P2 a = pt( s->GetStart() ), b = pt( s->GetEnd() );
            out.push_back( { { a.x, a.y }, { b.x, a.y }, { b.x, b.y }, { a.x, b.y } } );
        }
        else if( s->GetShape() == SHAPE_T::POLY )
        {
            const SHAPE_POLY_SET& ps = s->GetPolyShape();

            if( ps.OutlineCount() )
            {
                std::vector<P2> poly;

                for( int i = 0; i < ps.COutline( 0 ).PointCount(); i++ )
                    poly.push_back( pt( ps.COutline( 0 ).CPoint( i ) ) );

                out.push_back( poly );
            }
        }
        else if( s->GetShape() == SHAPE_T::CIRCLE )
        {
            P2              c = pt( s->GetStart() ), e = pt( s->GetEnd() );
            double          r = std::hypot( e.x - c.x, e.y - c.y );
            std::vector<P2> poly;

            for( int i = 0; i < 32; i++ )
                poly.push_back( { c.x + r * std::cos( i * M_PI / 16 ), c.y + r * std::sin( i * M_PI / 16 ) } );

            out.push_back( poly );
        }
    }

    for( const ZONE* z : aBoard->Zones() )
    {
        if( !z->GetLayerSet().Contains( layer ) || !z->Outline()->OutlineCount() )
            continue;

        std::vector<P2>       poly;
        const SHAPE_LINE_CHAIN& o = z->Outline()->COutline( 0 );

        for( int i = 0; i < o.PointCount(); i++ )
            poly.push_back( pt( o.CPoint( i ) ) );

        out.push_back( poly );
    }

    return out;
}


/// hit.ts pointInPoly: the even-odd ray cast.
bool pointInPoly( const std::vector<P2>& poly, double x, double y )
{
    bool in = false;

    for( size_t i = 0, j = poly.size() - 1; i < poly.size(); j = i++ )
    {
        const P2& a = poly[i];
        const P2& b = poly[j];

        if( ( a.y > y ) != ( b.y > y ) && x < ( b.x - a.x ) * ( y - a.y ) / ( b.y - a.y ) + a.x )
            in = !in;
    }

    return in;
}


double segDist( const P2& a, const P2& b, const P2& p )
{
    double dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    double t = l2 ? std::max( 0.0, std::min( 1.0, ( ( p.x - a.x ) * dx + ( p.y - a.y ) * dy ) / l2 ) ) : 0;
    return std::hypot( a.x + t * dx - p.x, a.y + t * dy - p.y );
}


bool covered( const std::vector<std::vector<P2>>& polys, const P2& p, double half )
{
    for( const std::vector<P2>& poly : polys )
    {
        if( poly.size() < 3 || !pointInPoly( poly, p.x, p.y ) )
            continue;

        double d = std::numeric_limits<double>::infinity();

        for( size_t i = 0; i < poly.size(); i++ )
            d = std::min( d, segDist( poly[i], poly[( i + 1 ) % poly.size()], p ) );

        if( d >= half - 1e-6 )
            return true;
    }

    return false;
}


double r4( double v )
{
    return std::round( v * 1e4 ) / 1e4;
}

} // namespace


PRINTED_SETTINGS PrintedSettings( const nlohmann::json& aProject )
{
    PRINTED_SETTINGS s;

    if( !aProject.is_object() || !aProject.contains( "junction" ) || !aProject["junction"].is_object() )
        return s;

    const nlohmann::json& j = aProject["junction"];

    if( !j.contains( "printed_electronics" ) || !j["printed_electronics"].is_object() )
        return s;

    const nlohmann::json& p = j["printed_electronics"];
    s.enabled = p.contains( "enabled" ) && p["enabled"].is_boolean() && p["enabled"].get<bool>();

    if( p.contains( "dielectric_layer" ) && p["dielectric_layer"].is_string()
        && !p["dielectric_layer"].get<std::string>().empty() )
    {
        s.layer = p["dielectric_layer"].get<std::string>();
    }

    if( p.contains( "margin" ) && p["margin"].is_number() && p["margin"].get<double>() >= 0 )
        s.margin = p["margin"].get<double>();

    return s;
}


std::vector<CROSSING> Crossovers( const BOARD* aBoard, const PRINTED_SETTINGS& aSettings )
{
    std::vector<CROSSING> out;

    if( !aBoard )
        return out;

    std::vector<TRACE>           ts = traces( aBoard );
    std::vector<std::vector<P2>> polys = dielectricPolys( aBoard, aSettings.layer );

    for( size_t i = 0; i < ts.size(); i++ )
    {
        for( size_t j = i + 1; j < ts.size(); j++ )
        {
            const TRACE& A = ts[i];
            const TRACE& B = ts[j];

            if( A.layer == B.layer || ( !A.net.empty() && A.net == B.net ) )
                continue;

            P2 p;

            if( !intersect( A.a, A.b, B.a, B.b, p ) )
                continue;

            CROSSING c;
            c.half = std::max( A.w, B.w ) / 2 + aSettings.margin;
            c.x = r4( p.x );
            c.y = r4( p.y );
            c.layers = { A.layer, B.layer };
            c.nets = { A.net, B.net };
            c.ids = { A.id, B.id };
            c.covered = covered( polys, p, c.half );
            out.push_back( c );
        }
    }

    return out;
}


std::vector<PATCH> DielectricPatches( const BOARD* aBoard, const PRINTED_SETTINGS& aSettings,
                                      std::vector<CROSSING>* aOpen )
{
    std::vector<PATCH> boxes;

    for( const CROSSING& c : Crossovers( aBoard, aSettings ) )
    {
        if( c.covered )
            continue;

        if( aOpen )
            aOpen->push_back( c );

        // the crossing's place is rounded to 0.1 um: the patch is that much larger so the exact crossing stays covered
        double h = c.half + 1e-4;
        PATCH  b{ c.x - h, c.y - h, c.x + h, c.y + h };
        auto  hit = std::find_if( boxes.begin(), boxes.end(),
                                  [&]( const PATCH& q )
                                  {
                                      return q.x0 <= b.x1 && b.x0 <= q.x1 && q.y0 <= b.y1 && b.y0 <= q.y1;
                                  } );

        if( hit != boxes.end() )
        {
            hit->x0 = std::min( hit->x0, b.x0 );
            hit->y0 = std::min( hit->y0, b.y0 );
            hit->x1 = std::max( hit->x1, b.x1 );
            hit->y1 = std::max( hit->y1, b.y1 );
        }
        else
        {
            boxes.push_back( b );
        }
    }

    // rounded outwards to 0.1 um, so a crossing on a patch's edge stays covered
    for( PATCH& b : boxes )
    {
        b = { std::floor( b.x0 * 1e4 ) / 1e4, std::floor( b.y0 * 1e4 ) / 1e4, std::ceil( b.x1 * 1e4 ) / 1e4,
              std::ceil( b.y1 * 1e4 ) / 1e4 };
    }

    return boxes;
}


std::string ToFixed( double v, int aDigits )
{
    if( !std::isfinite( v ) )
        return std::isnan( v ) ? "NaN" : ( v > 0 ? "Infinity" : "-Infinity" );

    bool neg = v < 0;
    char exact[512];
    // the exact decimal value of the double, then rounded half away from zero by hand (toFixed's "larger n")
    std::snprintf( exact, sizeof( exact ), "%.80f", std::abs( v ) );
    std::string s( exact );
    size_t      dot = s.find( '.' );
    std::string ip = s.substr( 0, dot ), fp = s.substr( dot + 1 );
    std::string digits = ip + fp.substr( 0, aDigits );
    bool        up = fp.size() > (size_t) aDigits && fp[aDigits] >= '5';

    if( up )
    {
        int k = (int) digits.size() - 1;

        while( k >= 0 && digits[k] == '9' )
            digits[k--] = '0';

        if( k < 0 )
            digits.insert( digits.begin(), '1' );
        else
            digits[k]++;
    }

    std::string intPart = digits.substr( 0, digits.size() - aDigits );
    std::string out = intPart.empty() ? "0" : intPart;

    if( aDigits > 0 )
        out += "." + digits.substr( digits.size() - aDigits );

    return neg ? "-" + out : out;
}

} // namespace ANALYSIS
