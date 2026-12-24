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

#include "board_extras.h"
#include "board_physics.h"   // ANALYSIS_ERROR

#include <cmath>
#include <map>

#include <board.h>
#include <board_statistics_report.h>
#include <footprint.h>
#include <geometry/shape_poly_set.h>
#include <pad.h>
#include <pcb_track.h>

using json = nlohmann::json;

namespace ANALYSIS
{

bool IsHoleItem( const BOARD_ITEM* aItem )
{
    if( !aItem )
        return false;

    if( aItem->Type() == PCB_VIA_T )
        return true;

    if( aItem->Type() != PCB_FOOTPRINT_T )
        return false;

    const FOOTPRINT* fp = static_cast<const FOOTPRINT*>( aItem );

    if( fp->GetFPID().GetLibItemName().wx_str().Lower().Contains( wxS( "mountinghole" ) ) )
        return true;

    if( fp->Pads().empty() )
        return false;

    for( const PAD* pad : fp->Pads() )
    {
        if( !pad->HasHole() )
            return false;
    }

    // every pad a hole, and all of them at one place (a plated mounting hole with its ring of vias is still one)
    for( const PAD* pad : fp->Pads() )
    {
        if( pad->GetAttribute() == PAD_ATTRIB::NPTH )
            continue;

        if( ( pad->GetPosition() - fp->Pads().front()->GetPosition() ).EuclideanNorm() > pcbIUScale.mmToIU( 5 ) )
            return false;
    }

    return true;
}


VECTOR2I PartCentre( const FOOTPRINT* aPart )
{
    if( aPart->Pads().empty() )
        return aPart->GetPosition();

    BOX2I box;
    bool  first = true;

    for( const PAD* pad : aPart->Pads() )
    {
        if( first )
            box = BOX2I( pad->GetPosition(), VECTOR2I( 0, 0 ) );
        else
            box.Merge( pad->GetPosition() );

        first = false;
    }

    return box.Centre();
}


namespace
{

/// The part's body: its courtyard on its side, else its box without text.
bool bodyHolds( const FOOTPRINT* aPart, const VECTOR2I& aPt, double& aArea )
{
    const SHAPE_POLY_SET& cy = aPart->GetCourtyard( aPart->IsFlipped() ? B_CrtYd : F_CrtYd );

    if( cy.OutlineCount() > 0 )
    {
        aArea = std::abs( SHAPE_POLY_SET( cy ).Area() );
        return cy.Contains( aPt );
    }

    BOX2I b = aPart->GetBoundingBox( false );
    aArea = (double) b.GetWidth() * b.GetHeight();
    return b.Contains( aPt );
}


VECTOR2I itemPos( const BOARD_ITEM* aItem )
{
    if( aItem->Type() == PCB_FOOTPRINT_T )
    {
        const FOOTPRINT* fp = static_cast<const FOOTPRINT*>( aItem );
        return fp->Pads().empty() ? fp->GetPosition() : PartCentre( fp );
    }

    return aItem->GetPosition();
}

} // namespace


void PlanAlignToCentres( const BOARD* aBoard, const std::vector<BOARD_ITEM*>& aItems, FOOTPRINT* aTarget,
                         const std::string& aAxis, std::vector<CENTRE_MOVE>& aMoves,
                         std::vector<CENTRE_SKIP>& aSkipped )
{
    const bool doX = aAxis != "y", doY = aAxis != "x";

    for( BOARD_ITEM* it : aItems )
    {
        if( !IsHoleItem( it ) || it == aTarget )
            continue;

        if( it->IsLocked() )
        {
            aSkipped.push_back( { it, "locked" } );
            continue;
        }

        VECTOR2I   at = itemPos( it );
        FOOTPRINT* part = aTarget;

        if( !part )
        {
            double best = 0;

            for( FOOTPRINT* fp : aBoard->Footprints() )
            {
                if( fp == it || IsHoleItem( fp ) )
                    continue;

                double area = 0;

                if( bodyHolds( fp, at, area ) && ( !part || area < best ) )
                {
                    part = fp;
                    best = area;
                }
            }
        }

        if( !part )
        {
            aSkipped.push_back( { it, "it is not over a part" } );
            continue;
        }

        VECTOR2I c = PartCentre( part );
        VECTOR2I d( doX ? c.x - at.x : 0, doY ? c.y - at.y : 0 );

        if( d.x == 0 && d.y == 0 )
            continue;

        aMoves.push_back( { it, part, d } );
    }
}


json AlignCentresJson( const BOARD* aBoard, const json& aRequest )
{
    std::map<KIID, BOARD_ITEM*> byId;

    for( FOOTPRINT* fp : aBoard->Footprints() )
        byId[fp->m_Uuid] = fp;

    for( PCB_TRACK* t : aBoard->Tracks() )
        byId[t->m_Uuid] = t;

    std::vector<BOARD_ITEM*> items;

    if( aRequest.contains( "ids" ) && aRequest["ids"].is_array() )
    {
        for( const json& id : aRequest["ids"] )
        {
            if( !id.is_string() )
                continue;

            auto it = byId.find( KIID( id.get<std::string>() ) );

            if( it != byId.end() )
                items.push_back( it->second );
        }
    }

    FOOTPRINT* target = nullptr;

    if( aRequest.contains( "target" ) && aRequest["target"].is_string() )
    {
        auto it = byId.find( KIID( aRequest["target"].get<std::string>() ) );

        if( it == byId.end() || it->second->Type() != PCB_FOOTPRINT_T )
            throw ANALYSIS_ERROR( "The target part is not on the board." );

        target = static_cast<FOOTPRINT*>( it->second );
    }
    else
    {
        // one selected part that is not a hole is the target
        for( BOARD_ITEM* it : items )
        {
            if( it->Type() == PCB_FOOTPRINT_T && !IsHoleItem( it ) )
            {
                if( target )
                {
                    target = nullptr;
                    break;
                }

                target = static_cast<FOOTPRINT*>( it );
            }
        }
    }

    std::vector<CENTRE_MOVE> moves;
    std::vector<CENTRE_SKIP> skipped;
    PlanAlignToCentres( aBoard, items, target, aRequest.value( "axis", std::string( "both" ) ), moves, skipped );

    json out = { { "moves", json::array() }, { "skipped", json::array() } };

    for( const CENTRE_MOVE& m : moves )
    {
        out["moves"].push_back( { { "id", m.item->m_Uuid.AsStdString() },
                                  { "dx", pcbIUScale.IUTomm( m.delta.x ) },
                                  { "dy", pcbIUScale.IUTomm( m.delta.y ) },
                                  { "part", m.part->GetReference().ToStdString() } } );
    }

    for( const CENTRE_SKIP& s : skipped )
        out["skipped"].push_back( { { "id", s.item->m_Uuid.AsStdString() }, { "reason", s.reason } } );

    return out;
}


json BoardAreasJson( const BOARD* aBoard, const json& aRequest )
{
    BOARD_STATISTICS_OPTIONS o;
    o.subtractHolesFromBoardArea = aRequest.value( "subtract_holes", false );
    o.subtractHolesFromCopperAreas = aRequest.value( "subtract_holes_from_copper", false );

    BOARD_STATISTICS_DATA d;
    InitializeBoardStatisticsData( d );
    ComputeBoardStatistics( const_cast<BOARD*>( aBoard ), o, d );

    auto mm2 = []( double a ) { return std::round( a / 1e12 * 1e4 ) / 1e4; };

    return { { "has_outline", d.hasOutline },
             { "board_area", mm2( d.boardArea ) },
             { "front_copper_area", mm2( d.frontCopperArea ) },
             { "back_copper_area", mm2( d.backCopperArea ) },
             { "front_exposed_copper_area", mm2( d.frontExposedCopperArea ) },
             { "back_exposed_copper_area", mm2( d.backExposedCopperArea ) } };
}

} // namespace ANALYSIS
