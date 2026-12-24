/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation; either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include "keepout_shapes.h"

#include <map>
#include <memory>
#include <mutex>

#include <wx/regex.h>

#include <board.h>
#include <board_design_settings.h>
#include <convert_basic_shapes_to_polygon.h>
#include <footprint.h>
#include <geometry/shape_poly_set.h>
#include <pcb_shape.h>
#include <zone.h>


namespace
{
struct BOARD_AREAS
{
    wxString                           fingerprint;
    std::vector<ZONE*>                 zones;       ///< the current areas
    std::map<KIID, ZONE*>              byShape;
    std::vector<std::unique_ptr<ZONE>> owned;       ///< every area made, current and retired
};

std::mutex                              g_lock;
std::map<const BOARD*, BOARD_AREAS>     g_boards;


bool isKeepoutWord( const wxString& aText )
{
    // "Keep-Out", "Keepout", "Keep Out", "KEEP_OUT", "Keep-Outs", "Keep-Out Layer"
    static wxRegEx re( wxS( "^keep[ _-]?outs?( +layer)?$" ), wxRE_ADVANCED | wxRE_ICASE );
    return re.Matches( aText );
}


/// The keep-out layers of the board: layer -> the copper layers it keeps clear.
std::map<PCB_LAYER_ID, LSET> keepoutLayers( const BOARD* aBoard )
{
    std::map<PCB_LAYER_ID, LSET> out;
    LSET                         copper = aBoard->GetEnabledLayers() & LSET::AllCuMask();

    for( PCB_LAYER_ID layer : aBoard->GetEnabledLayers().Seq() )
    {
        if( IsCopperLayer( layer ) )
            continue;

        wxString name = aBoard->GetLayerName( layer );

        if( name == LSET::Name( layer ) )
            continue;   // no user name

        LSET targets = KEEPOUT_SHAPES::Targets( name, copper );

        if( targets.any() )
            out[layer] = targets;
    }

    return out;
}


bool isShapeKind( const PCB_SHAPE* aShape )
{
    switch( aShape->GetShape() )
    {
    case SHAPE_T::RECTANGLE:
    case SHAPE_T::CIRCLE:
    case SHAPE_T::POLY:
    case SHAPE_T::SEGMENT:
    case SHAPE_T::ARC:
    case SHAPE_T::BEZIER:
        return true;
    default:
        return false;
    }
}


void forEachKeepoutShape( const BOARD* aBoard, const std::map<PCB_LAYER_ID, LSET>& aLayers,
                          const std::function<void( PCB_SHAPE*, FOOTPRINT* )>& aFunc )
{
    for( BOARD_ITEM* item : aBoard->Drawings() )
    {
        if( item->Type() == PCB_SHAPE_T && aLayers.count( item->GetLayer() ) )
        {
            PCB_SHAPE* shape = static_cast<PCB_SHAPE*>( item );

            if( isShapeKind( shape ) )
                aFunc( shape, nullptr );
        }
    }

    for( FOOTPRINT* fp : aBoard->Footprints() )
    {
        for( BOARD_ITEM* item : fp->GraphicalItems() )
        {
            if( item->Type() == PCB_SHAPE_T && aLayers.count( item->GetLayer() ) )
            {
                PCB_SHAPE* shape = static_cast<PCB_SHAPE*>( item );

                if( isShapeKind( shape ) )
                    aFunc( shape, fp );
            }
        }
    }
}


/// What the areas are made from, to know when to make them again.
wxString fingerprintOf( const BOARD* aBoard, const std::map<PCB_LAYER_ID, LSET>& aLayers )
{
    wxString out;

    for( const auto& [layer, targets] : aLayers )
        out << (int) layer << wxS( ":" ) << targets.FmtHex() << wxS( ";" );

    forEachKeepoutShape( aBoard, aLayers,
            [&]( PCB_SHAPE* aShape, FOOTPRINT* aFP )
            {
                BOX2I bbox = aShape->GetBoundingBox();

                out << aShape->m_Uuid.AsString() << (int) aShape->GetShape() << (int) aShape->GetLayer()
                    << aShape->GetStart().x << ',' << aShape->GetStart().y << ',' << aShape->GetEnd().x << ','
                    << aShape->GetEnd().y << ',' << aShape->GetWidth() << ',' << bbox.GetX() << ','
                    << bbox.GetY() << ',' << bbox.GetWidth() << ',' << bbox.GetHeight();

                if( aShape->GetShape() == SHAPE_T::ARC )
                    out << ',' << aShape->GetArcMid().x << ',' << aShape->GetArcMid().y;

                if( aShape->GetShape() == SHAPE_T::POLY )
                {
                    const SHAPE_POLY_SET& poly = aShape->GetPolyShape();
                    out << ',' << poly.TotalVertices();

                    for( auto it = poly.CIterate(); it; it++ )
                        out << ',' << it->x << ',' << it->y;
                }

                if( aShape->GetShape() == SHAPE_T::BEZIER )
                    out << ',' << aShape->GetBezierC1().x << ',' << aShape->GetBezierC1().y << ','
                        << aShape->GetBezierC2().x << ',' << aShape->GetBezierC2().y;

                if( aFP )
                    out << '@' << aFP->m_Uuid.AsString();

                out << ';';
            } );

    return out;
}


/// The area a shape keeps clear: its whole inside for a closed shape, its stroke for a line.
bool areaOf( const BOARD* aBoard, PCB_SHAPE* aShape, SHAPE_POLY_SET& aArea )
{
    int maxError = aBoard->GetDesignSettings().m_MaxError;

    switch( aShape->GetShape() )
    {
    case SHAPE_T::RECTANGLE:
    {
        std::vector<VECTOR2I> corners = aShape->GetRectCorners();
        SHAPE_LINE_CHAIN      chain;

        for( const VECTOR2I& c : corners )
            chain.Append( c );

        chain.SetClosed( true );
        aArea.AddOutline( chain );
        break;
    }

    case SHAPE_T::CIRCLE:
        if( aShape->GetRadius() <= 0 )
            return false;

        TransformCircleToPolygon( aArea, aShape->GetCenter(), aShape->GetRadius(), maxError, ERROR_INSIDE );
        break;

    case SHAPE_T::POLY:
        if( aShape->GetPolyShape().OutlineCount() == 0 )
            return false;

        for( int ii = 0; ii < aShape->GetPolyShape().OutlineCount(); ++ii )
            aArea.AddOutline( aShape->GetPolyShape().COutline( ii ) );

        break;

    case SHAPE_T::SEGMENT:
    case SHAPE_T::ARC:
    case SHAPE_T::BEZIER:
    {
        // A barrier as wide as its stroke (a hairline keeps a sliver of 10 um)
        std::unique_ptr<PCB_SHAPE> stroke( static_cast<PCB_SHAPE*>( aShape->Clone() ) );

        if( stroke->GetWidth() <= 0 )
            stroke->SetWidth( pcbIUScale.mmToIU( 0.01 ) );

        stroke->TransformShapeToPolygon( aArea, aShape->GetLayer(), 0, maxError, ERROR_OUTSIDE );
        break;
    }

    default:
        return false;
    }

    aArea.Simplify();
    return aArea.OutlineCount() > 0;
}
} // namespace


LSET KEEPOUT_SHAPES::Targets( const wxString& aName, const LSET& aCopper )
{
    wxString name = aName;
    name.Trim( true ).Trim( false );

    if( name.IsEmpty() )
        return LSET();

    if( isKeepoutWord( name ) )
        return aCopper;

    // "<side or copper layer><separator>Keep-Out"
    static wxRegEx re( wxS( "^(.+?)[ ._-]+(keep[ _-]?outs?( +layer)?)$" ), wxRE_ADVANCED | wxRE_ICASE );

    if( !re.Matches( name ) )
        return LSET();

    wxString side = re.GetMatch( name, 1 ).Trim( true ).Trim( false );
    wxString lower = side.Lower();

    if( lower == wxS( "f" ) || lower == wxS( "top" ) || lower == wxS( "front" ) )
        return aCopper.Contains( F_Cu ) ? LSET( { F_Cu } ) : LSET();

    if( lower == wxS( "b" ) || lower == wxS( "bottom" ) || lower == wxS( "back" ) )
        return aCopper.Contains( B_Cu ) ? LSET( { B_Cu } ) : LSET();

    for( PCB_LAYER_ID cu : aCopper.Seq() )
    {
        wxString cuName = LSET::Name( cu ).Lower();

        if( cuName == lower || cuName == lower + wxS( ".cu" ) )
            return LSET( { cu } );
    }

    return LSET();
}


const std::vector<ZONE*>& KEEPOUT_SHAPES::Zones( const BOARD* aBoard )
{
    static const std::vector<ZONE*> none;

    if( !aBoard )
        return none;

    std::lock_guard<std::mutex> guard( g_lock );

    std::map<PCB_LAYER_ID, LSET> layers = keepoutLayers( aBoard );
    BOARD_AREAS&                 areas = g_boards[aBoard];

    if( layers.empty() )
    {
        areas.zones.clear();
        areas.byShape.clear();
        areas.fingerprint.clear();
        return areas.zones;
    }

    wxString fingerprint = fingerprintOf( aBoard, layers );

    if( fingerprint == areas.fingerprint )
        return areas.zones;

    areas.fingerprint = fingerprint;
    areas.zones.clear();
    areas.byShape.clear();

    forEachKeepoutShape( aBoard, layers,
            [&]( PCB_SHAPE* aShape, FOOTPRINT* aFP )
            {
                SHAPE_POLY_SET area;

                if( !areaOf( aBoard, aShape, area ) )
                    return;

                BOARD_ITEM_CONTAINER* parent = aFP ? static_cast<BOARD_ITEM_CONTAINER*>( aFP )
                                                   : static_cast<BOARD_ITEM_CONTAINER*>( const_cast<BOARD*>( aBoard ) );
                auto zone = std::make_unique<ZONE>( parent );

                const_cast<KIID&>( zone->m_Uuid ) = aShape->m_Uuid;
                zone->SetIsRuleArea( true );
                zone->SetDoNotAllowTracks( true );
                zone->SetDoNotAllowVias( true );
                zone->SetDoNotAllowPads( true );
                zone->SetDoNotAllowZoneFills( true );
                zone->SetDoNotAllowFootprints( false );
                zone->SetLayerSet( layers.at( aShape->GetLayer() ) );
                zone->SetZoneName( wxString::Format( _( "keep-out shape on %s" ),
                                                     aBoard->GetLayerName( aShape->GetLayer() ) ) );
                *zone->Outline() = area;
                zone->Outline()->BuildBBoxCaches();

                areas.zones.push_back( zone.get() );
                areas.byShape[aShape->m_Uuid] = zone.get();
                areas.owned.push_back( std::move( zone ) );
            } );

    return areas.zones;
}


ZONE* KEEPOUT_SHAPES::Find( const BOARD* aBoard, const KIID& aShapeId )
{
    std::lock_guard<std::mutex> guard( g_lock );

    auto board = g_boards.find( aBoard );

    if( board == g_boards.end() )
        return nullptr;

    auto it = board->second.byShape.find( aShapeId );
    return it == board->second.byShape.end() ? nullptr : it->second;
}


void KEEPOUT_SHAPES::Forget( const BOARD* aBoard )
{
    std::lock_guard<std::mutex> guard( g_lock );
    g_boards.erase( aBoard );
}
