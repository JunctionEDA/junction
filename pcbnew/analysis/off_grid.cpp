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


#include "off_grid.h"
#include "board_physics.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <footprint.h>
#include <pad.h>
#include <pcb_dimension.h>
#include <pcb_shape.h>
#include <pcb_text.h>
#include <pcb_textbox.h>
#include <pcb_track.h>
#include <string_utils.h>

namespace ANALYSIS
{

/// JavaScript's Math.round (halves go up).
static double jsRound( double v )
{
    return std::floor( v + 0.5 );
}


static double r6( double v )
{
    return jsRound( v * 1e6 ) / 1e6;
}


static double mmOf( int v )
{
    return v / 1e6;
}


static int iuOf( double v )
{
    return (int) std::llround( v * 1e6 );
}


struct G
{
    double gx, gy, ox, oy;
};


static G gridOf( const BOARD* aBoard, const GRID_SPEC& g )
{
    if( !( g.gx > 0 ) || !( g.gy > 0 ) )
        throw ANALYSIS_ERROR( "the grid must be larger than zero" );

    if( g.hasOrigin )
        return { g.gx, g.gy, g.ox, g.oy };

    VECTOR2I o = aBoard->GetDesignSettings().GetGridOrigin();
    return { g.gx, g.gy, mmOf( o.x ), mmOf( o.y ) };
}


static PT snapPoint( const PT& p, const G& g )
{
    return { r6( g.ox + jsRound( ( p.x - g.ox ) / g.gx ) * g.gx ), r6( g.oy + jsRound( ( p.y - g.oy ) / g.gy ) * g.gy ) };
}


static PT offOf( const PT& p, const G& g )
{
    PT s = snapPoint( p, g );
    return { r6( s.x - p.x ), r6( s.y - p.y ) };
}


static PT ptOf( const VECTOR2I& v )
{
    return { mmOf( v.x ), mmOf( v.y ) };
}


/// The web's item kind for a board graphic (gr_line, gr_rect, ..., dimension), "" for what the finder skips.
static std::string graphicKind( const BOARD_ITEM* it )
{
    switch( it->Type() )
    {
    case PCB_SHAPE_T:
        switch( static_cast<const PCB_SHAPE*>( it )->GetShape() )
        {
        case SHAPE_T::SEGMENT:     return "gr_line";
        case SHAPE_T::RECTANGLE:   return "gr_rect";
        case SHAPE_T::ARC:         return "gr_arc";
        case SHAPE_T::CIRCLE:      return "gr_circle";
        case SHAPE_T::POLY:        return "gr_poly";
        case SHAPE_T::BEZIER:      return "gr_curve";
        case SHAPE_T::ELLIPSE:     return "gr_ellipse";
        case SHAPE_T::ELLIPSE_ARC: return "gr_ellipse_arc";
        default:                   return "";
        }

    case PCB_TEXT_T:    return "gr_text";
    case PCB_TEXTBOX_T: return "gr_text_box";
    case PCB_DIM_ALIGNED_T:
    case PCB_DIM_LEADER_T:
    case PCB_DIM_CENTER_T:
    case PCB_DIM_RADIAL_T:
    case PCB_DIM_ORTHOGONAL_T: return "dimension";
    default: return "";
    }
}


/// transforms.ts anchorOf: where the item is held when the whole of it moves.
static PT anchorOf( const BOARD_ITEM* it )
{
    switch( it->Type() )
    {
    case PCB_FOOTPRINT_T:
    case PCB_VIA_T: return ptOf( it->GetPosition() );
    case PCB_TEXT_T: return ptOf( static_cast<const PCB_TEXT*>( it )->GetTextPos() );
    case PCB_TRACE_T:
    case PCB_ARC_T: return ptOf( static_cast<const PCB_TRACK*>( it )->GetStart() );
    case PCB_TEXTBOX_T: return ptOf( static_cast<const PCB_TEXTBOX*>( it )->GetStart() );
    case PCB_SHAPE_T:
    {
        const PCB_SHAPE* s = static_cast<const PCB_SHAPE*>( it );

        switch( s->GetShape() )
        {
        case SHAPE_T::ARC:
        {
            PT c = ptOf( s->GetCenter() );
            return { r6( c.x ), r6( c.y ) };
        }
        case SHAPE_T::CIRCLE:
        case SHAPE_T::ELLIPSE:
        case SHAPE_T::ELLIPSE_ARC: return ptOf( s->GetCenter() );
        case SHAPE_T::POLY:
            if( s->GetPolyShape().OutlineCount() && s->GetPolyShape().COutline( 0 ).PointCount() )
                return ptOf( s->GetPolyShape().COutline( 0 ).CPoint( 0 ) );

            break;
        default: return ptOf( s->GetStart() );
        }

        break;
    }
    default:
        if( const PCB_DIMENSION_BASE* d = dynamic_cast<const PCB_DIMENSION_BASE*>( it ) )
            return ptOf( d->GetStart() );

        break;
    }

    BOX2I b = it->GetBoundingBox();
    return ptOf( b.GetCenter() );
}


static std::string layerName( PCB_LAYER_ID l )
{
    return LSET::Name( l ).ToStdString();
}


static std::string capitalised( const std::string& aKind )
{
    std::string s = aKind.rfind( "gr_", 0 ) == 0 ? aKind.substr( 3 ) : aKind;

    if( !s.empty() )
        s[0] = (char) std::toupper( (unsigned char) s[0] );

    return s;
}


static std::string key( const PT& p )
{
    // to the nanometre first, so float noise in a computed pad centre does not tip a 0.1 um tie (off-grid.ts key)
    auto k = []( double v ) { return (long long) jsRound( jsRound( v * 1e6 ) / 100 ); };
    return std::to_string( k( p.x ) ) + "," + std::to_string( k( p.y ) );
}


OFF_GRID_REPORT OffGridReport( const BOARD* aBoard, const OFF_GRID_OPTIONS& o )
{
    G      g = gridOf( aBoard, o );
    double tol = std::max( 0.0, o.tolerance );

    OFF_GRID_REPORT rep;
    rep.gx = g.gx;
    rep.gy = g.gy;
    rep.ox = g.ox;
    rep.oy = g.oy;

    auto bad = [&]( const PT& d ) { return std::abs( d.x ) > tol || std::abs( d.y ) > tol; };

    std::set<std::string> land;

    if( o.tracks )
    {
        for( const FOOTPRINT* fp : aBoard->Footprints() )
        {
            for( const PAD* p : fp->Pads() )
                land.insert( key( ptOf( p->GetPosition() ) ) );
        }

        for( const PCB_TRACK* t : aBoard->Tracks() )
        {
            if( t->Type() == PCB_VIA_T )
                land.insert( key( ptOf( t->GetPosition() ) ) );
        }
    }

    std::set<std::string> seenEnd;

    auto addAnchor = [&]( const BOARD_ITEM* it, const std::string& kind, const std::string& name,
                          const std::string& layer )
    {
        rep.checked++;
        PT p = anchorOf( it );
        PT d = offOf( p, g );

        if( bad( d ) )
            rep.rows.push_back( { it->m_Uuid.AsStdString(), kind, name, layer, r6( p.x ), r6( p.y ), d.x, d.y } );
    };

    if( o.footprints )
    {
        for( const FOOTPRINT* fp : aBoard->Footprints() )
        {
            std::string ref = fp->GetReference().ToStdString();
            addAnchor( fp, "footprint", ref.empty() ? "footprint" : ref, layerName( fp->GetLayer() ) );
        }
    }

    for( const PCB_TRACK* t : aBoard->Tracks() )
    {
        if( t->Type() == PCB_VIA_T )
        {
            if( o.vias )
                addAnchor( t, "via", "Via", "" );

            continue;
        }

        if( !o.tracks )
            continue;

        for( int end = 0; end < 2; end++ )
        {
            PT p = ptOf( end == 0 ? t->GetStart() : t->GetEnd() );
            rep.checked++;

            if( land.count( key( p ) ) )
                continue;

            PT d = offOf( p, g );

            if( !bad( d ) )
                continue;

            if( !seenEnd.insert( key( p ) ).second )
                continue;   // one row for a point several tracks share

            rep.rows.push_back( { t->m_Uuid.AsStdString(), "track_end", end == 0 ? "Track start" : "Track end",
                                  layerName( t->GetLayer() ), r6( p.x ), r6( p.y ), d.x, d.y } );
        }
    }

    if( o.graphics )
    {
        for( const BOARD_ITEM* it : aBoard->Drawings() )
        {
            std::string kind = graphicKind( it );

            if( !kind.empty() )
                addAnchor( it, kind, capitalised( kind ), layerName( it->GetLayer() ) );
        }
    }

    auto order = []( const std::string& k ) { return k == "footprint" ? 0 : k == "via" ? 1 : k == "track_end" ? 2 : 3; };

    std::stable_sort( rep.rows.begin(), rep.rows.end(),
                      [&]( const OFF_GRID_ROW& a, const OFF_GRID_ROW& b )
                      {
                          if( order( a.kind ) != order( b.kind ) )
                              return order( a.kind ) < order( b.kind );

                          int c = StrNumCmp( wxString::FromUTF8( a.name ), wxString::FromUTF8( b.name ), CMP_T::IGNORE_CASE );

                          if( c )
                              return c < 0;

                          if( a.y != b.y )
                              return a.y < b.y;

                          return a.x < b.x;
                      } );

    return rep;
}


static bool perPoint( const BOARD_ITEM* it )
{
    if( it->Type() == PCB_TRACE_T )
        return true;

    if( it->Type() == PCB_SHAPE_T )
    {
        SHAPE_T s = static_cast<const PCB_SHAPE*>( it )->GetShape();
        return s == SHAPE_T::SEGMENT || s == SHAPE_T::RECTANGLE || s == SHAPE_T::POLY;
    }

    return false;
}


static VECTOR2I iuPt( const PT& p )
{
    return { iuOf( p.x ), iuOf( p.y ) };
}


static VECTOR2I snapIu( const VECTOR2I& v, const G& g )
{
    return iuPt( snapPoint( ptOf( v ), g ) );
}


/// Put one item on the grid; false when it already is.
static bool alignItem( BOARD_ITEM* it, const G& g, const BEFORE_CHANGE& aBefore )
{
    if( perPoint( it ) )
    {
        if( it->Type() == PCB_TRACE_T )
        {
            PCB_TRACK* t = static_cast<PCB_TRACK*>( it );
            VECTOR2I   s = snapIu( t->GetStart(), g ), e = snapIu( t->GetEnd(), g );

            if( s == t->GetStart() && e == t->GetEnd() )
                return false;

            aBefore( it );
            t->SetStart( s );
            t->SetEnd( e );
            return true;
        }

        PCB_SHAPE* sh = static_cast<PCB_SHAPE*>( it );

        if( sh->GetShape() == SHAPE_T::POLY )
        {
            SHAPE_POLY_SET poly = sh->GetPolyShape();
            bool           moved = false;

            for( int k = 0; k < poly.TotalVertices(); k++ )
            {
                VECTOR2I v = poly.CVertex( k );
                VECTOR2I s = snapIu( v, g );

                if( s != v )
                {
                    moved = true;
                    poly.SetVertex( k, s );
                }
            }

            if( !moved )
                return false;

            aBefore( it );
            sh->SetPolyShape( poly );
            return true;
        }

        VECTOR2I s = snapIu( sh->GetStart(), g ), e = snapIu( sh->GetEnd(), g );

        if( s == sh->GetStart() && e == sh->GetEnd() )
            return false;

        aBefore( it );
        sh->SetStart( s );
        sh->SetEnd( e );
        return true;
    }

    PT d = offOf( anchorOf( it ), g );

    if( std::abs( d.x ) < 1e-9 && std::abs( d.y ) < 1e-9 )
        return false;

    aBefore( it );
    it->Move( iuPt( d ) );
    return true;
}


int AlignToGrid( BOARD* aBoard, const std::vector<BOARD_ITEM*>& aItems, const GRID_SPEC& aGrid,
                 const BEFORE_CHANGE& aBefore )
{
    G   g = gridOf( aBoard, aGrid );
    int n = 0;

    for( BOARD_ITEM* it : aItems )
    {
        if( !it || it->GetParentFootprint() )
            continue;   // a footprint's own items move with it

        if( alignItem( it, g, aBefore ) )
            n++;
    }

    return n;
}


int FixOffGrid( BOARD* aBoard, const std::vector<OFF_GRID_ROW>& aRows, const GRID_SPEC& aGrid,
                const BEFORE_CHANGE& aBefore )
{
    G                           g = gridOf( aBoard, aGrid );
    std::map<std::string, PT>   ends;
    int                         n = 0;
    std::map<KIID, BOARD_ITEM*> byId;

    for( FOOTPRINT* fp : aBoard->Footprints() )
        byId[fp->m_Uuid] = fp;

    for( PCB_TRACK* t : aBoard->Tracks() )
        byId[t->m_Uuid] = t;

    for( BOARD_ITEM* d : aBoard->Drawings() )
        byId[d->m_Uuid] = d;

    for( const OFF_GRID_ROW& r : aRows )
    {
        if( r.kind == "track_end" )
        {
            ends[key( { r.x, r.y } )] = snapPoint( { r.x, r.y }, g );
            continue;
        }

        auto it = byId.find( KIID( r.id ) );

        if( it != byId.end() && alignItem( it->second, g, aBefore ) )
            n++;
    }

    if( ends.empty() )
        return n;

    for( PCB_TRACK* t : aBoard->Tracks() )
    {
        if( t->Type() == PCB_VIA_T )
            continue;

        VECTOR2I s0 = t->GetStart(), e0 = t->GetEnd();
        auto     ts = ends.find( key( ptOf( s0 ) ) );
        auto     te = ends.find( key( ptOf( e0 ) ) );

        if( ts == ends.end() && te == ends.end() )
            continue;

        aBefore( t );
        VECTOR2I s = ts != ends.end() ? iuPt( ts->second ) : s0;
        VECTOR2I e = te != ends.end() ? iuPt( te->second ) : e0;

        if( t->Type() == PCB_ARC_T )
        {
            // the middle moves by the ends' average move
            PCB_ARC* a = static_cast<PCB_ARC*>( t );
            VECTOR2I m = a->GetMid() + ( ( s - s0 ) + ( e - e0 ) ) / 2;
            a->SetMid( m );
        }

        t->SetStart( s );
        t->SetEnd( e );
        n++;
    }

    return n;
}


std::string OffGridCsv( const std::vector<OFF_GRID_ROW>& aRows )
{
    auto cell = []( const std::string& v )
    {
        if( v.find_first_of( "\"," ) == std::string::npos )
            return v;

        std::string o = "\"";

        for( char c : v )
            o += c == '"' ? std::string( "\"\"" ) : std::string( 1, c );

        return o + "\"";
    };

    std::string out = "Kind,Name,Layer,X (mm),Y (mm),Off X (mm),Off Y (mm)";

    for( const OFF_GRID_ROW& r : aRows )
    {
        out += "\n" + cell( r.kind ) + "," + cell( r.name ) + "," + cell( r.layer ) + "," + Num( r.x, 6 ) + ","
               + Num( r.y, 6 ) + "," + Num( -r.dx, 6 ) + "," + Num( -r.dy, 6 );
    }

    return out;
}

} // namespace ANALYSIS
