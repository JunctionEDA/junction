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

#include "pns_headless_session.h"
#include "pns_debug_decorator.h"

#include <algorithm>
#include <limits>
#include <map>

#include <board.h>
#include <board_commit.h>
#include <board_design_settings.h>
#include <collab/pcb_collab_sync.h>
#include <connectivity/connectivity_algo.h>
#include <connectivity/connectivity_data.h>
#include <ratsnest/ratsnest_data.h>
#include <drc/drc_engine.h>
#include <eda_group.h>
#include <footprint.h>
#include <geometry/shape_arc.h>
#include <geometry/shape_line_chain.h>
#include <geometry/shape_poly_set.h>
#include <geometry/shape_segment.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_track.h>
#include <tool/tool_manager.h>
#include <tools/pcb_grid_helper.h>
#include <zone.h>

#include "pns_arc.h"
#include "pns_drag_algo.h"
#include "pns_dragger.h"
#include "pns_line.h"
#include "pns_placement_algo.h"
#include "pns_router.h"
#include "pns_routing_settings.h"
#include "pns_segment.h"
#include "pns_solid.h"
#include "pns_via.h"
#include "router_preview_item.h"
#include "pns_meander.h"
#include "pns_meander_placer_base.h"

#include <generators/pcb_tuning_pattern.h>
#include <tools/generator_tool.h>
#include <pcb_generator.h>
#include <teardrop/teardrop.h>

using namespace PNS;

namespace
{
std::string layerName( PCB_LAYER_ID aLayer )
{
    if( aLayer < 0 )
        return std::string();

    return std::string( LSET::Name( aLayer ).ToUTF8() );
}


PCB_LAYER_ID layerByName( const std::string& aName )
{
    for( PCB_LAYER_ID layer : LSET::AllCuMask().Seq() )
    {
        if( layerName( layer ) == aName )
            return layer;
    }

    return UNDEFINED_LAYER;
}


nlohmann::json pointsOf( const SHAPE_LINE_CHAIN& aChain )
{
    nlohmann::json pts = nlohmann::json::array();

    for( int ii = 0; ii < aChain.PointCount(); ++ii )
    {
        pts.push_back( aChain.CPoint( ii ).x );
        pts.push_back( aChain.CPoint( ii ).y );
    }

    return pts;
}


nlohmann::json pt( const VECTOR2I& aP )
{
    return nlohmann::json::array( { aP.x, aP.y } );
}


std::string utf8( const wxString& aText )
{
    return std::string( aText.ToUTF8() );
}
} // namespace


PNS_HEADLESS_IFACE::PNS_HEADLESS_IFACE( BOARD* aBoard, TOOL_MANAGER* aToolMgr ) :
        m_toolMgr( aToolMgr ),
        m_visibleLayers( LSET::AllCuMask() ),
        m_highContrastLayer( UNDEFINED_LAYER ),
        m_items( nlohmann::json::array() ),
        m_changes( nlohmann::json::array() )
{
    SetBoard( aBoard );

    // A board editor's commit: the push keeps connectivity and the ratsnest in step
    m_commit = std::make_unique<BOARD_COMMIT>( m_toolMgr, true, false );
}


PNS_HEADLESS_IFACE::~PNS_HEADLESS_IFACE()
{
}


void PNS_HEADLESS_IFACE::EraseView()
{
    m_items = nlohmann::json::array();
    m_hidden.clear();
}


bool PNS_HEADLESS_IFACE::IsAnyLayerVisible( const PNS_LAYER_RANGE& aLayer ) const
{
    for( int i = aLayer.Start(); i <= aLayer.End(); i++ )
    {
        PCB_LAYER_ID layer = GetBoardLayerFromPNSLayer( i );

        if( layer >= 0 && m_visibleLayers.test( layer ) )
            return true;
    }

    return false;
}


bool PNS_HEADLESS_IFACE::IsItemVisible( const PNS::ITEM* aItem ) const
{
    // New items of the router have no parent yet and are always visible
    if( !aItem->Parent() )
        return true;

    BOARD_ITEM* item = aItem->Parent();

    if( m_highContrastLayer != UNDEFINED_LAYER )
        return item->IsOnLayer( m_highContrastLayer );

    return ( item->GetLayerSet() & m_visibleLayers ).any() || item->Type() == PCB_PAD_T
           || item->Type() == PCB_VIA_T;
}


void PNS_HEADLESS_IFACE::HideItem( PNS::ITEM* aItem )
{
    BOARD_ITEM* parent = aItem->Parent();

    if( !parent )
        return;

    m_hidden.insert( parent->m_Uuid.AsStdString() );

    // The teardrops on the hidden copper go with it, as on the desktop
    for( ZONE* td : m_board->Zones() )
    {
        if( td->IsTeardropArea() && td->GetBoundingBox().Intersects( parent->GetBoundingBox() )
            && td->Outline()->Collide( aItem->Shape( td->GetLayer() ) ) )
        {
            m_hidden.insert( td->m_Uuid.AsStdString() );
        }
    }
}


void PNS_HEADLESS_IFACE::DisplayItem( const PNS::ITEM* aItem, int aClearance, bool aEdit, int aFlags )
{
    if( aItem->IsVirtual() )
        return;

    if( ZONE* zone = dynamic_cast<ZONE*>( aItem->Parent() ) )
    {
        if( zone->GetIsRuleArea() )
            aFlags |= PNS_SEMI_SOLID;
    }

    if( aItem->Marker() & PNS::MK_VIOLATION )
        aFlags |= PNS_COLLISION;

    nlohmann::json out = { { "clr", aClearance } };

    if( aFlags & PNS_HEAD_TRACE )
        out["head"] = true;

    if( aFlags & PNS_COLLISION )
        out["coll"] = true;

    if( aFlags & PNS_SEMI_SOLID )
        out["semi"] = true;

    if( aEdit )
        out["edit"] = true;

    if( BOARD_ITEM* parent = aItem->Parent() )
        out["id"] = parent->m_Uuid.AsStdString();

    if( aItem->Net() )
        out["net"] = utf8( GetNetName( aItem->Net() ) );

    PCB_LAYER_ID layer = GetBoardLayerFromPNSLayer( aItem->Layers().Start() );
    out["layer"] = layerName( layer );

    switch( aItem->Kind() )
    {
    case PNS::ITEM::LINE_T:
    {
        const PNS::LINE* line = static_cast<const PNS::LINE*>( aItem );

        if( !line->SegmentCount() )
            return;

        out["k"] = "line";
        out["w"] = line->Width();
        out["pts"] = pointsOf( line->CLine() );
        break;
    }

    case PNS::ITEM::SEGMENT_T:
    {
        const PNS::SEGMENT* seg = static_cast<const PNS::SEGMENT*>( aItem );

        out["k"] = "line";
        out["w"] = seg->Width();
        out["pts"] = nlohmann::json::array( { seg->Seg().A.x, seg->Seg().A.y, seg->Seg().B.x, seg->Seg().B.y } );
        break;
    }

    case PNS::ITEM::ARC_T:
    {
        const PNS::ARC*  arc = static_cast<const PNS::ARC*>( aItem );
        const SHAPE_ARC* shape = static_cast<const SHAPE_ARC*>( arc->Shape( -1 ) );

        out["k"] = "line";
        out["w"] = arc->Width();
        out["pts"] = pointsOf( shape->ConvertToPolyline() );
        out["arc"] = nlohmann::json::array( { shape->GetP0().x, shape->GetP0().y, shape->GetArcMid().x,
                                              shape->GetArcMid().y, shape->GetP1().x, shape->GetP1().y } );
        break;
    }

    case PNS::ITEM::VIA_T:
    {
        const PNS::VIA* via = static_cast<const PNS::VIA*>( aItem );
        int             diameter = 0;

        for( int shapeLayer : via->UniqueShapeLayers() )
            diameter = std::max( diameter, via->Diameter( shapeLayer ) );

        out["k"] = "via";
        out["at"] = pt( via->Pos() );
        out["d"] = diameter;
        out["drill"] = via->Drill();
        out["layer"] = layerName( GetBoardLayerFromPNSLayer( via->Layers().Start() ) );
        out["layer2"] = layerName( GetBoardLayerFromPNSLayer( via->Layers().End() ) );
        break;
    }

    default:
    {
        // A pad, a zone outline, a graphic: whatever shape the router holds for it
        const SHAPE* shape = aItem->Shape( -1 );

        if( !shape )
            return;

        SHAPE_POLY_SET poly;
        shape->TransformToPolygon( poly, ARC_LOW_DEF, ERROR_INSIDE );

        nlohmann::json outlines = nlohmann::json::array();

        for( int ii = 0; ii < poly.OutlineCount(); ++ii )
            outlines.push_back( pointsOf( poly.COutline( ii ) ) );

        out["k"] = "solid";
        out["polys"] = std::move( outlines );

        // An edge cut is held with zero width for collisions; the host draws its outline
        if( BOARD_ITEM* boardItem = aItem->BoardItem() )
        {
            if( boardItem->IsOnLayer( Edge_Cuts ) )
                out["layer"] = "Edge.Cuts";
        }

        break;
    }
    }

    m_items.push_back( std::move( out ) );
}


void PNS_HEADLESS_IFACE::DisplayPathLine( const SHAPE_LINE_CHAIN& aLine, int aImportance )
{
    m_items.push_back( { { "k", "path" }, { "pts", pointsOf( aLine ) }, { "importance", aImportance } } );
}


void PNS_HEADLESS_IFACE::DisplayRatline( const SHAPE_LINE_CHAIN& aRatline, PNS::NET_HANDLE aNet )
{
    m_items.push_back( { { "k", "rat" }, { "pts", pointsOf( aRatline ) }, { "net", utf8( GetNetName( aNet ) ) } } );
}


nlohmann::json PNS_HEADLESS_IFACE::Preview() const
{
    nlohmann::json hidden = nlohmann::json::array();

    for( const std::string& id : m_hidden )
        hidden.push_back( id );

    return { { "items", m_items }, { "hidden", std::move( hidden ) } };
}


nlohmann::json PNS_HEADLESS_IFACE::TakeChanges()
{
    nlohmann::json out = std::move( m_changes );
    m_changes = nlohmann::json::array();
    return out;
}


std::map<KIID, ZONE*> SnapshotTeardrops( BOARD* aBoard )
{
    std::map<KIID, ZONE*> out;

    for( ZONE* zone : aBoard->Zones() )
    {
        if( zone->IsTeardropArea() )
            out[zone->m_Uuid] = zone;
    }

    return out;
}


void ReportTeardrops( BOARD* aBoard, const std::map<KIID, ZONE*>& aBefore, std::set<KIID>& aSeen,
                      nlohmann::json& aChanges )
{
    std::set<KIID> after;

    for( ZONE* zone : aBoard->Zones() )
    {
        if( !zone->IsTeardropArea() )
            continue;

        after.insert( zone->m_Uuid );

        if( !aBefore.count( zone->m_Uuid ) && aSeen.insert( zone->m_Uuid ).second )
            aChanges.push_back( PCB_COLLAB::WholeItemChange( zone, "ADDED" ) );
    }

    for( const auto& [id, zone] : aBefore )
    {
        if( after.count( id ) || !aSeen.insert( id ).second )
            continue;

        aChanges.push_back( { { "kind", "REMOVED" }, { "id", id.AsStdString() }, { "typeName", "ZONE" } } );

        // Off the board, and no undo list holds it
        if( aBoard->ResolveItem( id, true ) != zone )
            delete zone;
    }
}


void RebuildTeardrops( BOARD* aBoard, TOOL_MANAGER* aToolMgr, const std::string& aOp, nlohmann::json& aChanges )
{
    std::map<KIID, ZONE*> before = SnapshotTeardrops( aBoard );
    BOARD_COMMIT          commit( aToolMgr, true, false );
    TEARDROP_MANAGER      teardropMgr( aBoard, aToolMgr );

    if( aOp == "remove" )
    {
        for( ZONE* zone : aBoard->Zones() )
        {
            if( zone->IsTeardropArea() )
                commit.Remove( zone );
        }
    }
    else
    {
        teardropMgr.UpdateTeardrops( commit, nullptr, nullptr, true /* forceFullUpdate */ );
    }

    commit.Push( _( "Teardrops" ), SKIP_TEARDROPS | SKIP_UNDO | SKIP_SET_DIRTY );

    std::set<KIID> seen;
    ReportTeardrops( aBoard, before, seen, aChanges );
}


/**
 * Push a commit on a headless board and report it as the collaboration protocol's wire changes:
 * what it removes is named before the push, while the items are still on the board; what it adds
 * or changes is read afterwards, as it then stands.  A footprint child is a change of its
 * footprint, as PCB_COLLAB_SYNC sends it.  Removed items are freed (no undo list takes them).
 */
void PushHeadlessCommit( BOARD* aBoard, BOARD_COMMIT& aCommit, const wxString& aMessage, int aFlags,
                         nlohmann::json& aChanges )
{
    std::vector<BOARD_ITEM*> removed;
    std::vector<KIID>        upserts;
    std::set<KIID>           seen;

    auto note = [&]( const COMMIT::COMMIT_LINE& aEntry )
    {
        BOARD_ITEM* item = dynamic_cast<BOARD_ITEM*>( aEntry.m_item );

        if( !item || item->Type() == PCB_MARKER_T || item->Type() == PCB_NETINFO_T )
            return;

        int type = aEntry.m_type & CHT_TYPE;

        if( FOOTPRINT* parentFP = item->GetParentFootprint() )
        {
            item = parentFP;
            type = CHT_MODIFY;
        }

        if( type == CHT_REMOVE )
        {
            if( seen.insert( item->m_Uuid ).second )
            {
                aChanges.push_back( PCB_COLLAB::WholeItemChange( item, "REMOVED" ) );
                removed.push_back( item );
            }
        }
        else if( seen.insert( item->m_Uuid ).second )
        {
            upserts.push_back( item->m_Uuid );
        }
    };

    std::set<KIID> added;

    for( const COMMIT::COMMIT_LINE& entry : aCommit.GetEntries() )
    {
        if( ( entry.m_type & CHT_TYPE ) == CHT_ADD && entry.m_item )
            added.insert( entry.m_item->m_Uuid );

        note( entry );
    }

    // The push rebuilds the teardrops of the copper it touches (unless SKIP_TEARDROPS) and adds
    // those entries mid-push, after which it empties the commit: the board's teardrops are
    // compared before and after instead
    std::map<KIID, ZONE*> teardropsBefore;

    if( !( aFlags & SKIP_TEARDROPS ) )
        teardropsBefore = SnapshotTeardrops( aBoard );

    // The push empties the commit; the items whose net it propagated from a pad are noted apart
    std::vector<KIID> propagated;

    CN_CONNECTIVITY_ALGO::SetPropagationLog( &propagated );
    aCommit.Push( aMessage, aFlags );
    CN_CONNECTIVITY_ALGO::SetPropagationLog( nullptr );

    for( const KIID& id : propagated )
    {
        BOARD_ITEM* item = aBoard->ResolveItem( id, true );

        if( !item )
            continue;

        if( FOOTPRINT* parentFP = item->GetParentFootprint() )
            item = parentFP;

        if( seen.insert( item->m_Uuid ).second )
            upserts.push_back( item->m_Uuid );
    }

    for( const KIID& id : upserts )
    {
        if( BOARD_ITEM* item = aBoard->ResolveItem( id, true ) )
            aChanges.push_back( PCB_COLLAB::WholeItemChange( item, added.count( id ) ? "ADDED" : "MODIFIED" ) );
    }

    if( !( aFlags & SKIP_TEARDROPS ) )
        ReportTeardrops( aBoard, teardropsBefore, seen, aChanges );

    // No undo list took the removed items (SKIP_UNDO): they are ours to free once off the board
    for( BOARD_ITEM* item : removed )
    {
        if( aBoard->ResolveItem( item->m_Uuid, true ) == item )
            continue;

        if( EDA_GROUP* holder = item->GetParentGroup() )
            holder->RemoveItem( item );

        delete item;
    }
}


void PNS_HEADLESS_IFACE::pushCommit()
{
    // The teardrops of the copper it touches are rebuilt in the push, as on the desktop, and
    // reported with the route
    PushHeadlessCommit( m_board, *m_commit, _( "Routing" ),
                        m_commitFlags | SKIP_ENTERED_GROUP | SKIP_UNDO, m_changes );
    m_commit = std::make_unique<BOARD_COMMIT>( m_toolMgr, true, false );
}


PNS_HEADLESS_SESSION::PNS_HEADLESS_SESSION( BOARD* aBoard, TOOL_MANAGER* aToolMgr ) :
        m_board( aBoard ),
        m_worldDirty( true ),
        m_startItem( nullptr ),
        m_endItem( nullptr ),
        m_activeLayer( F_Cu ),
        m_originalActiveLayer( F_Cu ),
        m_routeLayerTop( F_Cu ),
        m_routeLayerBottom( B_Cu ),
        m_highContrast( false ),
        m_gridSnapping( true ),
        m_magneticPads( true ),
        m_magneticTracks( true ),
        m_dragging( false ),
        m_finished( false ),
        m_toolMgr( aToolMgr ),
        m_genTool( nullptr ),
        m_tunePattern( nullptr ),
        m_tunePicker( nullptr ),
        m_tuneMode( LENGTH_TUNING_MODE::SINGLE )
{
    m_iface = std::make_unique<PNS_HEADLESS_IFACE>( aBoard, aToolMgr );
    m_router = std::make_unique<PNS::ROUTER>();
    m_router->SetInterface( m_iface.get() );

    m_settings = std::make_unique<PNS::ROUTING_SETTINGS>( nullptr, "" );
    m_router->LoadSettings( m_settings.get() );

    m_gridHelper = std::make_unique<PCB_GRID_HELPER>();
    m_gridHelper->SetGridSize( VECTOR2D( 100000, 100000 ) );
    m_gridHelper->SetVisibleGridSize( VECTOR2D( 100000, 100000 ) );
}


PNS_HEADLESS_SESSION::~PNS_HEADLESS_SESSION()
{
    tuneCancel();

    if( m_router->RoutingInProgress() )
        m_router->StopRouting();
}


bool PNS_HEADLESS_SESSION::Active() const
{
    return m_router->RoutingInProgress() || m_tunePattern != nullptr;
}


void PNS_HEADLESS_SESSION::syncWorld()
{
    if( !m_worldDirty || m_router->RoutingInProgress() )
        return;

    m_iface->SetBoard( m_board );
    m_router->ClearWorld();
    m_router->SyncWorld();
    m_worldDirty = false;
    m_startItem = nullptr;
    m_endItem = nullptr;
}


PNS_HEADLESS_SESSION::EVENT PNS_HEADLESS_SESSION::readEvent( const nlohmann::json& aCmd ) const
{
    EVENT evt;

    if( aCmd.contains( "x" ) && aCmd.contains( "y" ) )
    {
        evt.pos = VECTOR2I( aCmd["x"].get<int>(), aCmd["y"].get<int>() );
        evt.hasPos = true;
    }

    evt.shift = aCmd.value( "shift", false );
    evt.ctrl = aCmd.value( "ctrl", false );
    evt.noGrid = aCmd.value( "noGrid", false );
    return evt;
}


/// ROUTING_SETTINGS by its parameter names ("tools.pns" of pcbnew.json).
void PNS_HEADLESS_SESSION::applySettings( const nlohmann::json& aSettings )
{
    if( !aSettings.is_object() )
        return;

    for( const auto& [key, value] : aSettings.items() )
    {
        if( value.is_boolean() )
            m_settings->Set<bool>( key, value.get<bool>() );
        else if( value.is_number_integer() )
            m_settings->Set<int>( key, value.get<int>() );
        else if( value.is_number() )
            m_settings->Set<double>( key, value.get<double>() );
    }

    m_settings->Load();
}


/// What the desktop keeps in the frame, the screen and BOARD_DESIGN_SETTINGS' session members.
void PNS_HEADLESS_SESSION::applyEditor( const nlohmann::json& aEditor )
{
    if( !aEditor.is_object() )
        return;

    BOARD_DESIGN_SETTINGS& bds = m_board->GetDesignSettings();

    if( aEditor.contains( "activeLayer" ) )
    {
        PCB_LAYER_ID layer = layerByName( aEditor["activeLayer"].get<std::string>() );

        if( layer != UNDEFINED_LAYER )
            m_activeLayer = layer;
    }

    if( aEditor.contains( "layerPair" ) && aEditor["layerPair"].is_array() && aEditor["layerPair"].size() == 2 )
    {
        PCB_LAYER_ID top = layerByName( aEditor["layerPair"][0].get<std::string>() );
        PCB_LAYER_ID bottom = layerByName( aEditor["layerPair"][1].get<std::string>() );

        if( top != UNDEFINED_LAYER && bottom != UNDEFINED_LAYER )
        {
            m_routeLayerTop = top;
            m_routeLayerBottom = bottom;
        }
    }

    if( aEditor.contains( "visibleLayers" ) && aEditor["visibleLayers"].is_array() )
    {
        LSET visible;

        for( const nlohmann::json& name : aEditor["visibleLayers"] )
        {
            PCB_LAYER_ID layer = layerByName( name.get<std::string>() );

            if( layer != UNDEFINED_LAYER )
                visible.set( layer );
        }

        m_iface->SetVisibleLayers( visible );
    }

    if( aEditor.contains( "highContrast" ) )
        m_highContrast = aEditor["highContrast"].get<bool>();

    if( aEditor.contains( "grid" ) && aEditor["grid"].is_object() )
    {
        const nlohmann::json& grid = aEditor["grid"];

        if( grid.contains( "size" ) && grid["size"].is_array() && grid["size"].size() == 2 )
        {
            VECTOR2D size( grid["size"][0].get<double>(), grid["size"][1].get<double>() );

            if( size.x >= 1 && size.y >= 1 )
            {
                m_gridHelper->SetGridSize( size );
                m_gridHelper->SetVisibleGridSize( size );
            }
        }

        if( grid.contains( "origin" ) && grid["origin"].is_array() && grid["origin"].size() == 2 )
            m_gridHelper->SetOrigin( VECTOR2I( grid["origin"][0].get<int>(), grid["origin"][1].get<int>() ) );

        if( grid.contains( "snap" ) )
            m_gridSnapping = grid["snap"].get<bool>();

        m_gridHelper->SetGridSnapping( m_gridSnapping );
    }

    if( aEditor.contains( "magneticPads" ) )
        m_magneticPads = aEditor["magneticPads"].get<bool>();

    if( aEditor.contains( "magneticTracks" ) )
        m_magneticTracks = aEditor["magneticTracks"].get<bool>();

    // The track / via / differential pair selection of the toolbar
    if( aEditor.contains( "customTrackWidth" ) )
        bds.SetCustomTrackWidth( aEditor["customTrackWidth"].get<int>() );

    if( aEditor.contains( "customViaSize" ) )
        bds.SetCustomViaSize( aEditor["customViaSize"].get<int>() );

    if( aEditor.contains( "customViaDrill" ) )
        bds.SetCustomViaDrill( aEditor["customViaDrill"].get<int>() );

    if( aEditor.contains( "trackIndex" ) )
    {
        int index = aEditor["trackIndex"].get<int>();

        if( index >= 0 && index < (int) bds.m_TrackWidthList.size() )
            bds.SetTrackWidthIndex( index );
    }

    if( aEditor.contains( "viaIndex" ) )
    {
        int index = aEditor["viaIndex"].get<int>();

        if( index >= 0 && index < (int) bds.m_ViasDimensionsList.size() )
            bds.SetViaSizeIndex( index );
    }

    // After the indexes: choosing a pre-defined size ends the custom one
    if( aEditor.contains( "useCustomTrackVia" ) )
        bds.UseCustomTrackViaSize( aEditor["useCustomTrackVia"].get<bool>() );

    if( aEditor.contains( "diffPairIndex" ) )
    {
        int index = aEditor["diffPairIndex"].get<int>();

        if( index >= 0 && index < (int) bds.m_DiffPairDimensionsList.size() )
            bds.SetDiffPairIndex( index );
    }

    if( aEditor.contains( "customDiffPair" ) && aEditor["customDiffPair"].is_object() )
    {
        const nlohmann::json& dp = aEditor["customDiffPair"];

        bds.SetCustomDiffPairWidth( dp.value( "width", bds.GetCustomDiffPairWidth() ) );
        bds.SetCustomDiffPairGap( dp.value( "gap", bds.GetCustomDiffPairGap() ) );
        bds.SetCustomDiffPairViaGap( dp.value( "viaGap", bds.GetCustomDiffPairViaGap() ) );
    }

    if( aEditor.contains( "useCustomDiffPair" ) )
        bds.UseCustomDiffPairDimensions( aEditor["useCustomDiffPair"].get<bool>() );

    if( aEditor.contains( "useConnectedWidth" ) )
        bds.m_UseConnectedTrackWidth = aEditor["useConnectedWidth"].get<bool>();

    if( aEditor.contains( "tempOverride" ) )
        bds.m_TempOverrideTrackWidth = aEditor["tempOverride"].get<bool>();

    m_iface->SetHighContrastLayer( m_highContrast ? m_activeLayer : UNDEFINED_LAYER );
}


/// TOOL_BASE::pickSingleItem
PNS::ITEM* PNS_HEADLESS_SESSION::pickSingleItem( const VECTOR2I& aWhere, NET_HANDLE aNet, int aLayer,
                                                 bool aIgnorePads )
{
    int tl = aLayer > 0 ? aLayer : m_iface->GetPNSLayerFromBoardLayer( m_activeLayer );
    int maxSlopRadius = std::max( m_gridHelper->GetGrid().x, m_gridHelper->GetGrid().y );

    static const int candidateCount = 5;
    ITEM*            prioritized[candidateCount];
    SEG::ecoord      dist[candidateCount];

    for( int i = 0; i < candidateCount; i++ )
    {
        prioritized[i] = nullptr;
        dist[i] = VECTOR2I::ECOORD_MAX;
    }

    auto haveCandidates = [&]()
    {
        for( ITEM* item : prioritized )
        {
            if( item )
                return true;
        }

        return false;
    };

    for( int slopRadius : { 0, maxSlopRadius } )
    {
        ITEM_SET candidates = m_router->QueryHoverItems( aWhere, slopRadius );

        for( ITEM* item : candidates.Items() )
        {
            if( !item->IsRoutable() )
                continue;

            if( !m_iface->IsPNSCopperLayer( item->Layers().Start() ) )
                continue;

            if( !m_iface->IsAnyLayerVisible( item->Layers() ) )
                continue;

            if( item->OfKind( ITEM::SOLID_T ) && aIgnorePads )
            {
                continue;
            }
            else if( m_router->Mode() == PNS::PNS_MODE_ROUTE_DIFF_PAIR || m_iface->GetNetCode( aNet ) <= 0
                     || item->Net() == aNet )
            {
                if( item->OfKind( ITEM::VIA_T | ITEM::SOLID_T ) )
                {
                    SEG::ecoord d = ( item->Shape( aLayer )->Centre() - aWhere ).SquaredEuclideanNorm();

                    if( d < dist[2] )
                    {
                        prioritized[2] = item;
                        dist[2] = d;
                    }

                    if( item->Layers().Overlaps( tl ) && d < dist[0] )
                    {
                        prioritized[0] = item;
                        dist[0] = d;
                    }
                }
                else // ITEM::SEGMENT_T | ITEM::ARC_T
                {
                    LINKED_ITEM* li = static_cast<LINKED_ITEM*>( item );
                    SEG::ecoord  d = std::min( ( li->Anchor( 0 ) - aWhere ).SquaredEuclideanNorm(),
                                               ( li->Anchor( 1 ) - aWhere ).SquaredEuclideanNorm() );

                    if( d < dist[3] )
                    {
                        prioritized[3] = item;
                        dist[3] = d;
                    }

                    if( item->Layers().Overlaps( tl ) && d < dist[1] )
                    {
                        prioritized[1] = item;
                        dist[1] = d;
                    }
                }
            }
            else if( item->OfKind( ITEM::SOLID_T ) && item->IsFreePad() )
            {
                // Allow free pads only when already inside pad
                if( item->Shape( -1 )->Collide( aWhere ) )
                {
                    prioritized[0] = item;
                    dist[0] = 0;
                }
            }
            else if( item->Net() == 0 && m_router->Settings().Mode() == RM_MarkObstacles )
            {
                // Allow unconnected items as last resort in RM_MarkObstacles mode
                if( item->Layers().Overlaps( tl ) )
                    prioritized[4] = item;
            }
        }

        if( haveCandidates() )
            break;
    }

    ITEM* rv = nullptr;

    for( ITEM* item : prioritized )
    {
        if( m_highContrast && item && !item->Layers().Overlaps( tl ) )
            item = nullptr;

        if( item && ( aLayer < 0 || item->Layers().Overlaps( aLayer ) ) )
        {
            rv = item;
            break;
        }
    }

    return rv;
}


/// TOOL_BASE::checkSnap
bool PNS_HEADLESS_SESSION::checkSnap( ITEM* aItem )
{
    ROUTING_SETTINGS& pnss = m_router->Settings();

    // Don't snap to items that move with the drag, or the cursor sticks to their old position
    if( m_startItem && aItem && m_router->GetState() == ROUTER::DRAG_SEGMENT && m_router->GetDragger() )
    {
        DRAGGER* dragger = dynamic_cast<DRAGGER*>( m_router->GetDragger() );

        if( dragger && dragger->IsDragOrigin( aItem ) )
            return false;
    }

    pnss.SetSnapToPads( m_magneticPads );
    pnss.SetSnapToTracks( m_magneticTracks );

    if( aItem )
    {
        if( aItem->OfKind( ITEM::VIA_T | ITEM::SEGMENT_T | ITEM::ARC_T ) )
            return pnss.GetSnapToTracks();
        else if( aItem->OfKind( ITEM::SOLID_T ) )
            return pnss.GetSnapToPads();
    }

    return false;
}


/// TOOL_BASE::snapToItem
VECTOR2I PNS_HEADLESS_SESSION::snapToItem( ITEM* aItem, const VECTOR2I& aP )
{
    GRID_HELPER_GRIDS grid = m_router->IsPlacingVia() ? GRID_VIAS : GRID_WIRES;

    if( !aItem || !m_iface->IsItemVisible( aItem ) )
        return m_gridHelper->Align( aP, grid );

    switch( aItem->Kind() )
    {
    case ITEM::SOLID_T:
    {
        PNS::SOLID* solid = static_cast<PNS::SOLID*>( aItem );

        if( solid->AnchorPoints().empty() )
            return solid->Anchor( 0 );

        VECTOR2I    anchor;
        SEG::ecoord minDist = std::numeric_limits<SEG::ecoord>::max();

        for( VECTOR2I anchorCandidate : solid->AnchorPoints() )
        {
            SEG::ecoord distSq = ( aP - anchorCandidate ).SquaredEuclideanNorm();

            if( distSq < minDist )
            {
                minDist = distSq;
                anchor = anchorCandidate;
            }
        }

        return anchor;
    }

    case ITEM::VIA_T:
        return static_cast<VIA*>( aItem )->Pos();

    case ITEM::SEGMENT_T:
    case ITEM::ARC_T:
    {
        LINKED_ITEM* li = static_cast<LINKED_ITEM*>( aItem );
        VECTOR2I     A = li->Anchor( 0 );
        VECTOR2I     B = li->Anchor( 1 );
        SEG::ecoord  w_sq = SEG::Square( li->Width() / 2 );
        SEG::ecoord  distA_sq = ( aP - A ).SquaredEuclideanNorm();
        SEG::ecoord  distB_sq = ( aP - B ).SquaredEuclideanNorm();

        if( distA_sq < w_sq || distB_sq < w_sq )
        {
            return ( distA_sq < distB_sq ) ? A : B;
        }
        else if( aItem->Kind() == ITEM::SEGMENT_T )
        {
            SEGMENT* seg = static_cast<SEGMENT*>( li );
            return m_gridHelper->AlignToSegment( aP, seg->Seg() );
        }
        else if( aItem->Kind() == ITEM::ARC_T )
        {
            ARC* arc = static_cast<ARC*>( li );
            return m_gridHelper->AlignToArc( aP, *static_cast<const SHAPE_ARC*>( arc->Shape( -1 ) ) );
        }

        break;
    }

    default:
        break;
    }

    return m_gridHelper->Align( aP, grid );
}


/// TOOL_BASE::updateStartItem
void PNS_HEADLESS_SESSION::updateStartItem( const EVENT& aEvent, bool aIgnorePads )
{
    int      tl = m_iface->GetPNSLayerFromBoardLayer( m_activeLayer );
    VECTOR2I pos = aEvent.hasPos ? aEvent.pos : m_startSnapPoint;

    if( aEvent.ctrl && aEvent.shift )
    {
        m_startItem = nullptr;
        m_startSnapPoint = pos;
        return;
    }

    m_gridHelper->SetUseGrid( m_gridSnapping && !aEvent.noGrid );
    m_gridHelper->SetSnap( !aEvent.shift );

    m_startItem = pickSingleItem( pos, nullptr, -1, aIgnorePads );

    if( !m_gridHelper->GetUseGrid() && m_startItem && !m_startItem->Layers().Overlaps( tl ) )
        m_startItem = nullptr;

    m_startSnapPoint = snapToItem( m_startItem, pos );
}


/// TOOL_BASE::updateEndItem
void PNS_HEADLESS_SESSION::updateEndItem( const EVENT& aEvent )
{
    m_gridHelper->SetUseGrid( m_gridSnapping && !aEvent.noGrid );
    m_gridHelper->SetSnap( !aEvent.shift );

    VECTOR2I mousePos = aEvent.hasPos ? aEvent.pos : m_endSnapPoint;

    if( m_router->Settings().Mode() != RM_MarkObstacles
        && ( m_router->GetCurrentNets().empty() || m_router->GetCurrentNets().front() == nullptr ) )
    {
        m_endSnapPoint = snapToItem( nullptr, mousePos );
        m_endItem = nullptr;
        return;
    }

    int layer = m_router->IsPlacingVia() ? -1 : m_router->GetCurrentLayer();

    ITEM* endItem = nullptr;

    for( NET_HANDLE net : m_router->GetCurrentNets() )
    {
        endItem = pickSingleItem( mousePos, net, layer, false );

        if( endItem )
            break;
    }

    if( m_gridHelper->GetSnap() && checkSnap( endItem ) )
    {
        m_endItem = endItem;
        m_endSnapPoint = snapToItem( endItem, mousePos );
    }
    else
    {
        m_endItem = nullptr;
        m_endSnapPoint = m_gridHelper->Align( mousePos, m_router->IsPlacingVia() ? GRID_VIAS : GRID_WIRES );
    }
}


/// ROUTER_TOOL::getStartLayer
PCB_LAYER_ID PNS_HEADLESS_SESSION::getStartLayer() const
{
    PCB_LAYER_ID tl = m_activeLayer;

    if( m_startItem )
    {
        int                    startLayer = m_iface->GetPNSLayerFromBoardLayer( tl );
        const PNS_LAYER_RANGE& ls = m_startItem->Layers();

        if( ls.Overlaps( startLayer ) )
            return tl;
        else
            return m_iface->GetBoardLayerFromPNSLayer( ls.Start() );
    }

    return tl;
}


/// ROUTER_TOOL::updateSizesAfterRouterEvent (aTargetLayer is a PNS layer)
void PNS_HEADLESS_SESSION::updateSizesAfterRouterEvent( int aTargetLayer, const VECTOR2I& aPos )
{
    std::vector<PNS::NET_HANDLE> nets = m_router->GetCurrentNets();

    PNS::SIZES_SETTINGS          sizes = m_router->Sizes();
    BOARD_DESIGN_SETTINGS&       bds = m_board->GetDesignSettings();
    std::shared_ptr<DRC_ENGINE>& drcEngine = bds.m_DRCEngine;
    DRC_CONSTRAINT               constraint;
    PCB_LAYER_ID                 targetLayer = m_iface->GetBoardLayerFromPNSLayer( aTargetLayer );

    PCB_TRACK dummyTrack( m_board );
    dummyTrack.SetFlags( ROUTER_TRANSIENT );
    dummyTrack.SetLayer( targetLayer );
    dummyTrack.SetNet( nets.empty() ? nullptr : static_cast<NETINFO_ITEM*>( nets[0] ) );
    dummyTrack.SetStart( aPos );
    dummyTrack.SetEnd( dummyTrack.GetStart() );

    constraint = drcEngine->EvalRules( CLEARANCE_CONSTRAINT, &dummyTrack, nullptr, targetLayer );

    if( constraint.m_Value.Min() >= bds.m_MinClearance )
    {
        sizes.SetClearance( constraint.m_Value.Min() );
        sizes.SetClearanceSource( constraint.GetName() );
    }
    else
    {
        sizes.SetClearance( bds.m_MinClearance );
        sizes.SetClearanceSource( _( "board minimum clearance" ) );
    }

    if( bds.UseNetClassTrack() || !sizes.TrackWidthIsExplicit() )
    {
        constraint = drcEngine->EvalRules( TRACK_WIDTH_CONSTRAINT, &dummyTrack, nullptr, targetLayer );

        if( !constraint.IsNull() )
        {
            int width = sizes.TrackWidth();

            // Only change the size if we're explicitly using the net class, or we're out of range
            // for our new constraints. Otherwise, just leave the track width alone so we don't
            // change for no reason.
            if( bds.UseNetClassTrack() || ( width < bds.m_TrackMinWidth ) || ( width < constraint.m_Value.Min() )
                || ( width > constraint.m_Value.Max() ) )
            {
                sizes.SetTrackWidth( std::max( bds.m_TrackMinWidth, constraint.m_Value.PinnedOpt() ) );
            }

            if( sizes.TrackWidth() == constraint.m_Value.PinnedOpt() )
                sizes.SetWidthSource( constraint.GetName() );
            else if( sizes.TrackWidth() == bds.m_TrackMinWidth )
                sizes.SetWidthSource( _( "board minimum track width" ) );
            else
                sizes.SetWidthSource( _( "existing track" ) );
        }
    }

    if( nets.size() >= 2 && ( bds.UseNetClassDiffPair() || !sizes.TrackWidthIsExplicit() ) )
    {
        PCB_TRACK dummyTrackB( m_board );
        dummyTrackB.SetFlags( ROUTER_TRANSIENT );
        dummyTrackB.SetLayer( targetLayer );
        dummyTrackB.SetNet( static_cast<NETINFO_ITEM*>( nets[1] ) );
        dummyTrackB.SetStart( aPos );
        dummyTrackB.SetEnd( dummyTrackB.GetStart() );

        constraint = drcEngine->EvalRules( TRACK_WIDTH_CONSTRAINT, &dummyTrack, &dummyTrackB, targetLayer );

        if( !constraint.IsNull() )
        {
            if( bds.UseNetClassDiffPair() || ( sizes.DiffPairWidth() < bds.m_TrackMinWidth )
                || ( sizes.DiffPairWidth() < constraint.m_Value.Min() )
                || ( sizes.DiffPairWidth() > constraint.m_Value.Max() ) )
            {
                sizes.SetDiffPairWidth( std::max( bds.m_TrackMinWidth, constraint.m_Value.PinnedOpt() ) );
            }

            if( sizes.DiffPairWidth() == constraint.m_Value.PinnedOpt() )
                sizes.SetDiffPairWidthSource( constraint.GetName() );
            else
                sizes.SetDiffPairWidthSource( _( "board minimum track width" ) );
        }

        constraint = drcEngine->EvalRules( DIFF_PAIR_GAP_CONSTRAINT, &dummyTrack, &dummyTrackB, targetLayer );

        if( !constraint.IsNull() )
        {
            if( bds.UseNetClassDiffPair() || ( sizes.DiffPairGap() < bds.m_MinClearance )
                || ( sizes.DiffPairGap() < constraint.m_Value.Min() )
                || ( sizes.DiffPairGap() > constraint.m_Value.Max() ) )
            {
                sizes.SetDiffPairGap( std::max( bds.m_MinClearance, constraint.m_Value.PinnedOpt() ) );
            }

            if( sizes.DiffPairGap() == constraint.m_Value.PinnedOpt() )
                sizes.SetDiffPairGapSource( constraint.GetName() );
            else
                sizes.SetDiffPairGapSource( _( "board minimum clearance" ) );
        }
    }

    m_router->UpdateSizes( sizes );
}


/// ROUTER_TOOL::switchLayerOnViaPlacement
void PNS_HEADLESS_SESSION::switchLayerOnViaPlacement()
{
    int activeLayer = m_iface->GetPNSLayerFromBoardLayer( m_activeLayer );
    int currentLayer = m_router->GetCurrentLayer();

    if( currentLayer != activeLayer )
        m_router->SwitchLayer( activeLayer );

    std::optional<int> newLayer = m_router->Sizes().PairedLayer( currentLayer );

    if( !newLayer )
        newLayer = m_router->Sizes().GetLayerTop();

    m_router->SwitchLayer( *newLayer );

    updateSizesAfterRouterEvent( *newLayer, m_endSnapPoint );
}


/// performRouting's syncRouterAndFrameLayer
void PNS_HEADLESS_SESSION::syncActiveLayer()
{
    if( !m_router->RoutingInProgress() )
        return;

    PCB_LAYER_ID pcbLayer = m_iface->GetBoardLayerFromPNSLayer( m_router->GetCurrentLayer() );

    if( pcbLayer >= 0 )
    {
        m_activeLayer = pcbLayer;
        m_iface->SetHighContrastLayer( m_highContrast ? m_activeLayer : UNDEFINED_LAYER );
    }
}


/// ROUTER_TOOL::prepareInteractive
bool PNS_HEADLESS_SESSION::prepareInteractive( const VECTOR2I& aStartPosition, wxString& aError )
{
    PCB_LAYER_ID pcbLayer = getStartLayer();
    int          pnsLayer = m_iface->GetPNSLayerFromBoardLayer( pcbLayer );

    if( !::IsCopperLayer( pcbLayer ) )
    {
        aError = _( "Tracks on Copper layers only." );
        return false;
    }

    m_originalActiveLayer = m_activeLayer;
    m_activeLayer = pcbLayer;

    PNS::SIZES_SETTINGS sizes( m_router->Sizes() );

    m_iface->SetStartLayerFromPCBNew( pcbLayer );

    m_board->GetDesignSettings().m_TempOverrideTrackWidth = false;
    m_iface->ImportSizes( sizes, m_startItem, nullptr, aStartPosition );
    sizes.AddLayerPair( m_iface->GetPNSLayerFromBoardLayer( m_routeLayerTop ),
                        m_iface->GetPNSLayerFromBoardLayer( m_routeLayerBottom ) );

    m_router->UpdateSizes( sizes );

    if( !m_router->StartRouting( m_startSnapPoint, m_startItem, pnsLayer ) )
    {
        aError = m_router->FailureReason();
        m_activeLayer = m_originalActiveLayer;
        return false;
    }

    m_endItem = nullptr;
    m_endSnapPoint = m_startSnapPoint;
    return true;
}


/// ROUTER_TOOL::finishInteractive
void PNS_HEADLESS_SESSION::finishInteractive()
{
    m_router->StopRouting();

    m_startItem = nullptr;
    m_endItem = nullptr;
    m_activeLayer = m_originalActiveLayer;
    m_iface->SetHighContrastLayer( m_highContrast ? m_activeLayer : UNDEFINED_LAYER );
    m_iface->SetCommitFlags( 0 );
}


/// The end of performRouting: commit what is placed, then finishInteractive
void PNS_HEADLESS_SESSION::endRouting()
{
    if( m_dragging )
    {
        // performDragging's end
        if( m_router->RoutingInProgress() )
            m_router->StopRouting();

        m_startItem = nullptr;
        m_endItem = nullptr;
        m_dragging = false;
        m_gridHelper->SetAuxAxes( false );
    }
    else
    {
        m_router->CommitRouting();
        finishInteractive();
    }

    m_finished = true;
}


/**
 * ROUTER_TOOL::handleLayerSwitch.  The command names the target: "to" = "next" | "prev" |
 * "toggle" | a layer name for the layer commands; for a via, "type" = "through" | "blind" |
 * "buried" | "micro" and, when the person picked the far layer in the layer dialog, "target".
 *
 * @return false when nothing was done (the desktop's early returns); aError when it said why.
 */
bool PNS_HEADLESS_SESSION::handleLayerSwitch( const nlohmann::json& aCmd, bool aForceVia, const EVENT& aEvent,
                                              wxString& aError )
{
    BOARD_DESIGN_SETTINGS& bds = m_board->GetDesignSettings();
    LSET                   enabledLayers = LSET::AllCuMask( bds.GetCopperLayerCount() );
    LSEQ                   layers = enabledLayers.UIOrder();

    PCB_LAYER_ID currentLayer = m_iface->GetBoardLayerFromPNSLayer( m_router->GetCurrentLayer() );
    PCB_LAYER_ID targetLayer = UNDEFINED_LAYER;

    std::string to = aForceVia ? std::string() : aCmd.value( "to", std::string() );

    if( to == "next" || to == "prev" )
    {
        size_t idx = 0;

        for( size_t i = 0; i < layers.size(); i++ )
        {
            if( layers[i] == currentLayer )
            {
                idx = i;
                break;
            }
        }

        size_t target_idx = to == "next" ? ( idx + 1 ) % layers.size()
                                         : ( idx > 0 ) ? ( idx - 1 ) : ( layers.size() - 1 );

        // issue: #14480: the neighbour may be invisible, switch to the next visible layer
        for( size_t i = 0; i < layers.size() - 1; i++ )
        {
            if( m_iface->IsAnyLayerVisible( PNS_LAYER_RANGE( m_iface->GetPNSLayerFromBoardLayer( layers[target_idx] ) ) ) )
            {
                targetLayer = layers[target_idx];
                break;
            }

            if( to == "next" )
                target_idx = ( target_idx + 1 ) % layers.size();
            else
                target_idx = target_idx > 0 ? target_idx - 1 : layers.size() - 1;
        }

        if( targetLayer == UNDEFINED_LAYER )
            return false;
    }
    else if( to == "toggle" )
    {
        targetLayer = currentLayer == m_routeLayerTop ? m_routeLayerBottom : m_routeLayerTop;
    }
    else if( !to.empty() )
    {
        targetLayer = layerByName( to );

        if( targetLayer == UNDEFINED_LAYER || !enabledLayers.test( targetLayer ) )
            return false;
    }

    if( targetLayer != UNDEFINED_LAYER )
    {
        if( targetLayer == currentLayer )
            return false;

        if( !aForceVia && m_router->SwitchLayer( m_iface->GetPNSLayerFromBoardLayer( targetLayer ) ) )
        {
            updateEndItem( aEvent );
            updateSizesAfterRouterEvent( m_iface->GetPNSLayerFromBoardLayer( targetLayer ), m_endSnapPoint );
            m_router->Move( m_endSnapPoint, m_endItem ); // refresh
            return true;
        }
    }

    PCB_LAYER_ID pairTop = m_routeLayerTop;
    PCB_LAYER_ID pairBottom = m_routeLayerBottom;

    PNS::SIZES_SETTINGS sizes = m_router->Sizes();

    VIATYPE viaType = VIATYPE::THROUGH;

    // Otherwise it is one of the router-specific via commands
    if( targetLayer == UNDEFINED_LAYER )
    {
        std::string type = aCmd.value( "type", std::string( "through" ) );

        viaType = type == "blind" ? VIATYPE::BLIND
                                  : type == "buried" ? VIATYPE::BURIED
                                                     : type == "micro" ? VIATYPE::MICROVIA : VIATYPE::THROUGH;

        // The far layer the person picked in the layer dialog (the "select layer" via commands)
        if( aCmd.contains( "target" ) )
        {
            if( currentLayer == UNDEFINED_LAYER )
                return false;

            targetLayer = layerByName( aCmd["target"].get<std::string>() );

            if( targetLayer == UNDEFINED_LAYER )
                return false;

            // One cannot place a blind/buried via on only one layer:
            if( viaType != VIATYPE::THROUGH && currentLayer == targetLayer )
                return false;
        }
    }

    // fixme: P&S supports more than one fixed layer pair. Update the dialog?
    sizes.ClearLayerPairs();

    // Convert blind/buried via to a through hole one, if it goes through all layers
    if( viaType != VIATYPE::THROUGH
        && ( ( targetLayer == B_Cu && currentLayer == F_Cu ) || ( targetLayer == F_Cu && currentLayer == B_Cu ) ) )
    {
        viaType = VIATYPE::THROUGH;
    }

    if( targetLayer == UNDEFINED_LAYER )
    {
        // Implicit layer selection
        if( viaType == VIATYPE::THROUGH )
        {
            // Try to switch to the nearest ratnest item's layer if we have one
            VECTOR2I        otherEnd;
            PNS_LAYER_RANGE otherEndLayers;
            PNS::ITEM*      otherEndItem = nullptr;

            if( !m_router->GetNearestRatnestAnchor( otherEnd, otherEndLayers, otherEndItem ) )
            {
                // use the default layer pair
                currentLayer = pairTop;
                targetLayer = pairBottom;
            }
            else
            {
                // use the layer of the other end, unless it is the same layer as the currently
                // active layer, in which case use the layer pair (if applicable)
                PCB_LAYER_ID otherEndLayerPcbId = m_iface->GetBoardLayerFromPNSLayer( otherEndLayers.Start() );
                const std::optional<int> pairedLayerPns = m_router->Sizes().PairedLayer( m_router->GetCurrentLayer() );

                const PNS_LAYER_RANGE allCopperLayers( m_iface->GetPNSLayerFromBoardLayer( F_Cu ),
                                                       m_iface->GetPNSLayerFromBoardLayer( B_Cu ) );

                // A through anchor connects on every copper layer, so it names no single target.
                const bool otherEndIsThrough = otherEndLayers == allCopperLayers
                                               || ( otherEndItem && otherEndItem->HasHole()
                                                    && otherEndItem->Hole()->Layers() == allCopperLayers );

                if( otherEndIsThrough )
                {
                    if( currentLayer == pairBottom )
                        targetLayer = pairTop;
                    else if( currentLayer == pairTop )
                        targetLayer = pairBottom;
                    else
                        targetLayer = pairTop;
                }
                else if( currentLayer == otherEndLayerPcbId && pairedLayerPns.has_value() )
                {
                    targetLayer = m_iface->GetBoardLayerFromPNSLayer( *pairedLayerPns );
                }
                else
                {
                    targetLayer = m_iface->GetBoardLayerFromPNSLayer( otherEndLayers.Start() );
                }
            }
        }
        else
        {
            if( currentLayer == pairTop || currentLayer == pairBottom )
            {
                // the current layer is on the defined layer pair, swap to the other side
                currentLayer = pairTop;
                targetLayer = pairBottom;
            }
            else
            {
                // the current layer is not part of the current layer pair,
                // so fallback and swap to the top layer of the pair by default
                targetLayer = pairTop;
            }

            // Do not create a broken via (i.e. a via on only one copper layer)
            if( currentLayer == targetLayer )
            {
                aError = _( "Via needs 2 different layers." );
                return false;
            }
        }
    }

    sizes.SetViaDiameter( bds.m_ViasMinSize );
    sizes.SetViaDrill( bds.m_MinThroughDrill );

    if( bds.UseNetClassVia() || viaType == VIATYPE::MICROVIA )
    {
        PCB_VIA dummyVia( m_board );
        dummyVia.SetViaType( viaType );
        dummyVia.SetLayerPair( currentLayer, targetLayer );

        if( !m_router->GetCurrentNets().empty() )
            dummyVia.SetNet( static_cast<NETINFO_ITEM*>( m_router->GetCurrentNets()[0] ) );

        DRC_CONSTRAINT constraint;

        constraint = bds.m_DRCEngine->EvalRules( VIA_DIAMETER_CONSTRAINT, &dummyVia, nullptr, currentLayer );

        if( !constraint.IsNull() )
            sizes.SetViaDiameter( constraint.m_Value.PinnedOpt() );

        constraint = bds.m_DRCEngine->EvalRules( HOLE_SIZE_CONSTRAINT, &dummyVia, nullptr, currentLayer );

        if( !constraint.IsNull() )
            sizes.SetViaDrill( constraint.m_Value.PinnedOpt() );
    }
    else
    {
        sizes.SetViaDiameter( bds.GetCurrentViaSize() );
        sizes.SetViaDrill( bds.GetCurrentViaDrill() );
    }

    sizes.SetViaType( viaType );
    sizes.AddLayerPair( m_iface->GetPNSLayerFromBoardLayer( currentLayer ),
                        m_iface->GetPNSLayerFromBoardLayer( targetLayer ) );

    m_router->UpdateSizes( sizes );

    if( !m_router->IsPlacingVia() )
        m_router->ToggleViaPlacement();

    if( m_router->RoutingInProgress() )
    {
        updateEndItem( aEvent );
        m_router->Move( m_endSnapPoint, m_endItem );
    }
    else
    {
        updateStartItem( aEvent );
    }

    return true;
}


/// What the host shows after a command: the router's state, its sizes, the preview, the changes.
nlohmann::json PNS_HEADLESS_SESSION::status( bool aOk, const wxString& aError )
{
    ROUTER::RouterState state = m_router->GetState();

    nlohmann::json out = { { "ok", aOk },
                           { "state", state == ROUTER::ROUTE_TRACK ? "route"
                                              : state == ROUTER::IDLE ? "idle" : "drag" },
                           { "activeLayer", layerName( m_activeLayer ) } };

    if( !aError.IsEmpty() )
        out["error"] = utf8( aError );

    if( m_finished )
        out["finished"] = true;

    nlohmann::json changes = m_iface->TakeChanges();

    if( !changes.empty() )
        out["changes"] = std::move( changes );

    if( !m_router->RoutingInProgress() )
    {
        out["cursor"] = pt( m_startSnapPoint );

        if( m_startItem && m_startItem->Parent() )
            out["startItem"] = m_startItem->Parent()->m_Uuid.AsStdString();

        return out;
    }

    const PNS::SIZES_SETTINGS& sizes = m_router->Sizes();

    out["cursor"] = pt( m_endSnapPoint );
    out["layer"] = layerName( m_iface->GetBoardLayerFromPNSLayer( m_router->GetCurrentLayer() ) );
    out["placingVia"] = m_router->IsPlacingVia();

    if( m_endItem && m_endItem->Parent() )
        out["endItem"] = m_endItem->Parent()->m_Uuid.AsStdString();

    nlohmann::json nets = nlohmann::json::array();

    for( NET_HANDLE net : m_router->GetCurrentNets() )
        nets.push_back( utf8( m_iface->GetNetName( net ) ) );

    out["nets"] = std::move( nets );
    out["sizes"] = { { "width", sizes.TrackWidth() },
                     { "widthSource", utf8( sizes.GetWidthSource() ) },
                     { "clearance", sizes.Clearance() },
                     { "clearanceSource", utf8( sizes.GetClearanceSource() ) },
                     { "viaDiameter", sizes.ViaDiameter() },
                     { "viaDrill", sizes.ViaDrill() },
                     { "dpWidth", sizes.DiffPairWidth() },
                     { "dpGap", sizes.DiffPairGap() },
                     { "dpWidthSource", utf8( sizes.GetDiffPairWidthSource() ) },
                     { "dpGapSource", utf8( sizes.GetDiffPairGapSource() ) } };

    if( m_router->GetState() == ROUTER::ROUTE_TRACK && m_router->Placer() )
    {
        out["start"] = pt( m_router->Placer()->CurrentStart() );
        out["end"] = pt( m_router->Placer()->CurrentEnd() );
        out["placed"] = m_router->Placer()->HasPlacedAnything();
    }

    if( m_dragging )
    {
        if( PNS::DRAG_ALGO* dragger = m_router->GetDragger() )
        {
            bool dragStatus = true;

            // "Track violates DRC." (Ctrl+click commits anyway)
            if( dragger->GetForceMarkObstaclesMode( &dragStatus ) && !dragStatus )
                out["violatesDrc"] = true;
        }
    }

    out["preview"] = m_iface->Preview();
    return out;
}


/// MainLoop's click: updateStartItem, then performRouting up to its event loop
nlohmann::json PNS_HEADLESS_SESSION::start( const nlohmann::json& aCmd )
{
    if( m_router->RoutingInProgress() )
        return status( false, wxS( "A route is in progress." ) );

    syncWorld();

    std::string mode = aCmd.value( "mode", std::string( "single" ) );
    m_router->SetMode( mode == "diffpair" ? PNS::PNS_MODE_ROUTE_DIFF_PAIR : PNS::PNS_MODE_ROUTE_SINGLE );

    EVENT evt = readEvent( aCmd );
    updateStartItem( evt );

    m_router->ClearViewDecorations();

    wxString error;

    if( !prepareInteractive( evt.hasPos ? evt.pos : m_startSnapPoint, error ) )
    {
        nlohmann::json out = status( false, error );

        // The obstacles the router marked to say why (ROUTER::markViolations of the refusal)
        out["preview"] = m_iface->Preview();
        m_router->ClearViewDecorations();
        return out;
    }

    return status();
}


/**
 * MainLoop's drag actions and InlineDrag: { ids?, mode?: "free" | "45", x, y }.  With ids the
 * named tracks, arcs and vias are dragged (a footprint by its pads); without, the item under
 * the point.
 */
nlohmann::json PNS_HEADLESS_SESSION::drag( const nlohmann::json& aCmd )
{
    if( m_router->RoutingInProgress() )
        return status( false, wxS( "A route is in progress." ) );

    syncWorld();

    EVENT evt = readEvent( aCmd );
    int   dragMode = PNS::DM_ANY;

    if( aCmd.value( "mode", std::string( "45" ) ) == "free" )
        dragMode |= PNS::DM_FREE_ANGLE;

    m_router->SetMode( PNS::PNS_MODE_ROUTE_SINGLE );
    m_router->ClearViewDecorations();

    PNS::ITEM_SET itemsToDrag;
    bool          component = false;

    if( aCmd.contains( "ids" ) && aCmd["ids"].is_array() )
    {
        for( const nlohmann::json& id : aCmd["ids"] )
        {
            BOARD_ITEM* item = m_board->ResolveItem( KIID( id.get<std::string>() ), true );

            if( !item )
                continue;

            if( item->Type() == PCB_FOOTPRINT_T )
            {
                component = true;

                for( PAD* pad : static_cast<FOOTPRINT*>( item )->Pads() )
                {
                    if( PNS::ITEM* solid = m_router->GetWorld()->FindItemByParent( pad ) )
                        itemsToDrag.Add( solid );
                }
            }
            else if( BOARD_CONNECTED_ITEM* conn = dynamic_cast<BOARD_CONNECTED_ITEM*>( item ) )
            {
                if( PNS::ITEM* ritem = m_router->GetWorld()->FindItemByParent( conn ) )
                    itemsToDrag.Add( ritem );
            }
        }

        if( itemsToDrag.Empty() )
            return status( false, wxS( "Nothing to drag." ) );
    }

    bool started = false;

    if( component )
    {
        m_startItem = nullptr;
        m_startSnapPoint = evt.pos;
        started = m_router->StartDragging( evt.pos, itemsToDrag, PNS::DM_COMPONENT );
    }
    else if( itemsToDrag.Size() > 1 )
    {
        m_startItem = itemsToDrag[0];
        m_startSnapPoint = evt.pos;
        started = m_router->StartDragging( evt.pos, itemsToDrag, dragMode );
    }
    else
    {
        if( itemsToDrag.Size() == 1 )
        {
            m_gridHelper->SetUseGrid( m_gridSnapping && !evt.noGrid );
            m_gridHelper->SetSnap( !evt.shift );
            m_startItem = itemsToDrag[0];
            m_startSnapPoint = snapToItem( m_startItem, evt.pos );
        }
        else
        {
            updateStartItem( evt, true );
        }

        if( !m_startItem )
            return status( false, wxS( "Nothing to drag." ) );

        started = m_router->StartDragging( m_startSnapPoint, m_startItem, dragMode );
    }

    if( !started )
    {
        m_startItem = nullptr;
        return status( false, m_router->FailureReason() );
    }

    m_dragging = true;
    m_endItem = nullptr;
    m_endSnapPoint = m_startSnapPoint;
    m_gridHelper->SetAuxAxes( true, m_startSnapPoint );
    return status();
}


/**
 * A whole route in one call, for scripts and tools: { points: [[x, y], ...], mode?, via? }.
 * The route starts at the first point, clicks at each one between and finishes at the last
 * (a double click).  A point may carry a third member, the layer to continue on: a via is
 * placed at that point (ROUTER_TOOL's via command, then the click).
 */
nlohmann::json PNS_HEADLESS_SESSION::path( const nlohmann::json& aCmd )
{
    if( !aCmd.contains( "points" ) || !aCmd["points"].is_array() || aCmd["points"].size() < 2 )
        return status( false, wxS( "A path needs two points or more." ) );

    const nlohmann::json& points = aCmd["points"];

    nlohmann::json first = aCmd;
    first["x"] = points[0][0];
    first["y"] = points[0][1];

    nlohmann::json out = start( first );

    if( !out.value( "ok", false ) )
        return out;

    nlohmann::json changes = nlohmann::json::array();

    auto collect = [&]( nlohmann::json& aResult )
    {
        if( aResult.contains( "changes" ) )
        {
            for( nlohmann::json& change : aResult["changes"] )
                changes.push_back( std::move( change ) );
        }
    };

    for( size_t ii = 1; ii < points.size() && m_router->RoutingInProgress(); ++ii )
    {
        const nlohmann::json& point = points[ii];
        bool                  last = ii + 1 == points.size();

        nlohmann::json step = { { "x", point[0] }, { "y", point[1] } };

        step["op"] = "move";
        out = Run( step );
        collect( out );

        if( point.size() > 2 && point[2].is_string() && !last )
        {
            nlohmann::json via = step;
            via["op"] = "via";
            via["target"] = point[2];
            out = Run( via );
            collect( out );
        }

        step["op"] = last ? "finish" : "fix";
        out = Run( step );
        collect( out );
    }

    if( m_router->RoutingInProgress() )
    {
        out = Run( { { "op", "cancel" } } );
        collect( out );
    }

    if( !changes.empty() )
        out["changes"] = std::move( changes );

    return out;
}


/**
 * ROUTER_TOOL::RouteSelected without its event loop: { ids, mode?, autoroute?, layer? }.
 *
 * For every pad of a named footprint and every named track, via or pad, each ratsnest line that
 * starts on it is routed: the route starts at the line's anchor and the router is asked to finish
 * it (routerAttemptFinish, what Autoroute Selected posts).  On the desktop a line the router cannot
 * finish is left for the person to finish by hand; here it is given up and counted in "failed",
 * with its start, so the host can show where.  The routes that finish are committed one by one,
 * as on the desktop, and come back as wire changes.
 */
nlohmann::json PNS_HEADLESS_SESSION::routeSelected( const nlohmann::json& aCmd )
{
    if( m_router->RoutingInProgress() )
        return status( false, wxS( "A route is in progress." ) );

    if( !aCmd.contains( "ids" ) || !aCmd["ids"].is_array() || aCmd["ids"].empty() )
        return status( false, wxS( "Nothing is selected." ) );

    syncWorld();

    std::string      modeName = aCmd.value( "mode", std::string( "single" ) );
    PNS::ROUTER_MODE mode = modeName == "diffpair" ? PNS::PNS_MODE_ROUTE_DIFF_PAIR : PNS::PNS_MODE_ROUTE_SINGLE;
    PCB_LAYER_ID     originalLayer = m_activeLayer;

    // The items in selection order, a footprint by its pads
    std::vector<BOARD_CONNECTED_ITEM*> itemList;

    for( const nlohmann::json& id : aCmd["ids"] )
    {
        if( !id.is_string() )
            continue;

        BOARD_ITEM* item = m_board->ResolveItem( KIID( id.get<std::string>() ), true );

        if( !item )
            continue;

        if( item->Type() == PCB_FOOTPRINT_T )
        {
            for( PAD* pad : static_cast<FOOTPRINT*>( item )->Pads() )
                itemList.push_back( pad );
        }
        else if( BOARD_CONNECTED_ITEM* conn = dynamic_cast<BOARD_CONNECTED_ITEM*>( item ) )
        {
            itemList.push_back( conn );
        }
    }

    std::shared_ptr<CONNECTIVITY_DATA> connectivity = m_board->GetConnectivity();
    nlohmann::json                     changes = nlohmann::json::array();
    nlohmann::json                     failed = nlohmann::json::array();
    int                                routed = 0;
    bool                               groupStart = true;

    auto collect = [&]()
    {
        for( nlohmann::json& change : m_iface->TakeChanges() )
            changes.push_back( std::move( change ) );
    };

    for( BOARD_CONNECTED_ITEM* item : itemList )
    {
        RN_NET* net = connectivity->GetRatsnestForNet( item->GetNetCode() );

        if( !net )
            continue;

        std::vector<std::shared_ptr<const CN_ANCHOR>> anchors;

        for( const CN_EDGE& edge : net->GetEdges() )
        {
            std::shared_ptr<const CN_ANCHOR> target = edge.GetTargetNode();
            std::shared_ptr<const CN_ANCHOR> source = edge.GetSourceNode();

            if( !source || source->Dirty() || !target || target->Dirty() )
                continue;

            if( source->Parent() == item )
                anchors.push_back( source );
            else if( target->Parent() == item )
                anchors.push_back( target );
        }

        for( const std::shared_ptr<const CN_ANCHOR>& anchor : anchors )
        {
            if( !anchor->Valid() )
                continue;

            m_activeLayer = originalLayer;
            m_startItem = m_router->GetWorld()->FindItemByParent( anchor->Parent() );
            m_startSnapPoint = anchor->Pos();
            m_router->SetMode( mode );

            if( groupStart )
                groupStart = false;
            else
                m_iface->SetCommitFlags( APPEND_UNDO );

            wxString error;
            bool     done = false;

            if( prepareInteractive( m_startSnapPoint, error ) )
            {
                // performRouting with routerAttemptFinish posted
                if( m_router->Finish() )
                {
                    endRouting();
                    done = true;
                }
                else
                {
                    error = m_router->FailureReason();
                    m_router->AbortPlacement();
                    finishInteractive();
                }
            }

            collect();

            if( done )
            {
                ++routed;
            }
            else
            {
                groupStart = true;
                failed.push_back( { { "at", pt( anchor->Pos() ) },
                                    { "net", utf8( item->GetNetname() ) },
                                    { "error", utf8( error ) } } );
            }
        }
    }

    m_iface->SetCommitFlags( 0 );
    m_activeLayer = originalLayer;
    m_router->ClearViewDecorations();

    nlohmann::json out = status();
    out["routed"] = routed;
    out["failed"] = std::move( failed );

    if( !changes.empty() )
        out["changes"] = std::move( changes );

    return out;
}


/// The board's generator tool, made once on the session's bare tool manager (no frame, no view:
/// GENERATOR_TOOL_PNS_PROXY::Reset falls back to the global settings, as kicad-cli's api server).
GENERATOR_TOOL* PNS_HEADLESS_SESSION::generatorTool()
{
    if( !m_genTool )
    {
        m_genTool = new GENERATOR_TOOL();
        m_toolMgr->RegisterTool( m_genTool );
        m_genTool->Reset( ::TOOL_BASE::MODEL_RELOAD );
    }
    else if( m_worldDirty && !m_tunePattern )
    {
        // The board was edited: the tool's router starts from it again
        m_genTool->Reset( ::TOOL_BASE::MODEL_RELOAD );
    }

    return m_genTool;
}


void PNS_HEADLESS_SESSION::tuneCancel()
{
    if( !m_tunePattern || !m_genTool )
        return;

    m_tunePattern->EditCancel( m_genTool, m_board, nullptr );
    delete m_tunePattern;
    m_tunePattern = nullptr;
    m_tunePreview = nlohmann::json();
}


namespace
{
nlohmann::json minOptMax( const MINOPTMAX<long long int>& aValue )
{
    return { { "min", aValue.HasMin() ? nlohmann::json( aValue.Min() ) : nlohmann::json() },
             { "opt", aValue.HasOpt() ? nlohmann::json( aValue.Opt() ) : nlohmann::json() },
             { "max", aValue.HasMax() ? nlohmann::json( aValue.Max() ) : nlohmann::json() } };
}


nlohmann::json minOptMax( const MINOPTMAX<int>& aValue )
{
    return { { "min", aValue.HasMin() ? nlohmann::json( aValue.Min() ) : nlohmann::json() },
             { "opt", aValue.HasOpt() ? nlohmann::json( aValue.Opt() ) : nlohmann::json() },
             { "max", aValue.HasMax() ? nlohmann::json( aValue.Max() ) : nlohmann::json() } };
}


template <typename T>
bool readMinOptMax( const nlohmann::json& aJson, MINOPTMAX<T>& aValue )
{
    if( !aJson.is_object() )
        return false;

    MINOPTMAX<T> value;

    if( aJson.contains( "min" ) && aJson["min"].is_number() )
        value.SetMin( aJson["min"].get<T>() );

    if( aJson.contains( "opt" ) && aJson["opt"].is_number() )
        value.SetOpt( aJson["opt"].get<T>() );

    if( aJson.contains( "max" ) && aJson["max"].is_number() )
        value.SetMax( aJson["max"].get<T>() );

    aValue = value;
    return true;
}


/// The tool's meander settings from the host's dialog (DIALOG_TUNING_PATTERN_PROPERTIES' fields).
void readMeanderSettings( const nlohmann::json& aJson, PNS::MEANDER_SETTINGS& aSettings )
{
    if( !aJson.is_object() )
        return;

    aSettings.m_minAmplitude = aJson.value( "minAmplitude", aSettings.m_minAmplitude );
    aSettings.m_maxAmplitude = aJson.value( "maxAmplitude", aSettings.m_maxAmplitude );
    aSettings.m_spacing = aJson.value( "spacing", aSettings.m_spacing );
    aSettings.m_cornerRadiusPercentage = aJson.value( "cornerRadiusPercentage", aSettings.m_cornerRadiusPercentage );
    aSettings.m_singleSided = aJson.value( "singleSided", aSettings.m_singleSided );
    aSettings.m_overrideCustomRules = aJson.value( "overrideCustomRules", aSettings.m_overrideCustomRules );
    aSettings.m_isTimeDomain = aJson.value( "isTimeDomain", aSettings.m_isTimeDomain );
    aSettings.m_lengthTolerance = aJson.value( "lengthTolerance", aSettings.m_lengthTolerance );

    if( aJson.contains( "cornerStyle" ) )
        aSettings.m_cornerStyle = aJson["cornerStyle"] == "chamfer" ? PNS::MEANDER_STYLE_CHAMFER
                                                                     : PNS::MEANDER_STYLE_ROUND;

    if( aJson.contains( "initialSide" ) )
    {
        std::string side = aJson["initialSide"].is_string() ? aJson["initialSide"].get<std::string>() : "";
        aSettings.m_initialSide = side == "left"    ? PNS::MEANDER_SIDE_LEFT
                                  : side == "right" ? PNS::MEANDER_SIDE_RIGHT
                                                    : PNS::MEANDER_SIDE_DEFAULT;
    }

    readMinOptMax( aJson.value( "targetLength", nlohmann::json() ), aSettings.m_targetLength );
    readMinOptMax( aJson.value( "targetLengthDelay", nlohmann::json() ), aSettings.m_targetLengthDelay );
    readMinOptMax( aJson.value( "targetSkew", nlohmann::json() ), aSettings.m_targetSkew );
    readMinOptMax( aJson.value( "targetSkewDelay", nlohmann::json() ), aSettings.m_targetSkewDelay );
    readMinOptMax( aJson.value( "targetSignalLength", nlohmann::json() ), aSettings.m_targetSignalLength );
}


nlohmann::json meanderSettingsJson( const PNS::MEANDER_SETTINGS& aSettings )
{
    return { { "minAmplitude", aSettings.m_minAmplitude },
             { "maxAmplitude", aSettings.m_maxAmplitude },
             { "spacing", aSettings.m_spacing },
             { "cornerStyle", aSettings.m_cornerStyle == PNS::MEANDER_STYLE_CHAMFER ? "chamfer" : "round" },
             { "cornerRadiusPercentage", aSettings.m_cornerRadiusPercentage },
             { "singleSided", aSettings.m_singleSided },
             { "initialSide", aSettings.m_initialSide == PNS::MEANDER_SIDE_LEFT    ? "left"
                              : aSettings.m_initialSide == PNS::MEANDER_SIDE_RIGHT ? "right"
                                                                                   : "default" },
             { "overrideCustomRules", aSettings.m_overrideCustomRules },
             { "isTimeDomain", aSettings.m_isTimeDomain },
             { "lengthTolerance", aSettings.m_lengthTolerance },
             { "targetLength", minOptMax( aSettings.m_targetLength ) },
             { "targetLengthDelay", minOptMax( aSettings.m_targetLengthDelay ) },
             { "targetSkew", minOptMax( aSettings.m_targetSkew ) },
             { "targetSkewDelay", minOptMax( aSettings.m_targetSkewDelay ) } };
}
} // namespace


/// The tuner's state for the host: what the desktop's TUNING_STATUS_VIEW_ITEM shows and the
/// tuned path the preview draws.
nlohmann::json PNS_HEADLESS_SESSION::tuneStatus( bool aOk, const wxString& aError )
{
    nlohmann::json out = { { "ok", aOk }, { "state", m_tunePattern ? "tune" : "idle" } };

    if( !aError.IsEmpty() )
        out["error"] = utf8( aError );

    if( m_finished )
        out["finished"] = true;

    if( m_tunePicker )
        out["picked"] = m_tunePicker->m_Uuid.AsStdString();

    if( m_tuneSettings )
        out["settings"] = meanderSettingsJson( *m_tuneSettings );

    if( m_tunePattern )
    {
        out["origin"] = pt( m_tunePattern->GetPosition() );
        out["end"] = pt( m_tunePattern->GetEnd() );
        out["layer"] = layerName( m_tunePattern->GetLayer() );
        out["patternSettings"] = meanderSettingsJson( m_tunePattern->GetSettings() );
        out["ruleTarget"] = m_tunePattern->HasRuleTarget();
    }

    if( !m_tunePreview.is_null() )
    {
        for( const auto& [key, value] : m_tunePreview.items() )
            out[key] = value;
    }

    return out;
}


/**
 * The length tuner (DRAWING_TOOL::PlaceTuningPattern without its event loop), one event per
 *  command: { op: "tune", step, x, y, mode?, threshold?, meander? }.
 *
 *   hover     motion before the first click: the track under the point (within threshold) is
 *             picked and a pattern is tried on it, so the status shows its length and target
 *   start     the first click: a pattern starts on the picked track, at its point nearest x, y
 *   move      motion after it: the pattern ends at x, y (its side from the end), meanders fitted
 *   fix       the second click: the pattern and its meanders are committed (wire changes); a
 *             pattern that needs no meanders or fits none is dropped with the reason, as on the
 *             desktop
 *   cancel    Esc / undo
 *   spacing / amplitude   { sign: 1 | -1 } the spacing / amplitude steps (the 1, 2, 3, 4 keys)
 *   settings  { settings } the tuning dialog's values for the patterns placed from now on
 *
 * mode = "single" | "diffpair" | "skew".  The answer has the pattern's settings, the tuned path
 * as preview items (the router's own shapes), the length or skew reached and the status.
 */
nlohmann::json PNS_HEADLESS_SESSION::tune( const nlohmann::json& aCmd )
{
    if( m_router->RoutingInProgress() )
        return tuneStatus( false, wxS( "A route is in progress." ) );

    std::string step = aCmd.value( "step", std::string() );
    EVENT       evt = readEvent( aCmd );
    std::string modeName = aCmd.value( "mode", std::string( "single" ) );
    int         mode = modeName == "diffpair" ? LENGTH_TUNING_MODE::DIFF_PAIR
                       : modeName == "skew"   ? LENGTH_TUNING_MODE::DIFF_PAIR_SKEW
                                              : LENGTH_TUNING_MODE::SINGLE;

    BOARD_DESIGN_SETTINGS& bds = m_board->GetDesignSettings();

    if( !m_tunePattern && ( !m_tuneSettings || mode != m_tuneMode ) )
    {
        m_tuneMode = mode;
        m_tuneSettings = std::make_unique<PNS::MEANDER_SETTINGS>(
                PCB_TUNING_PATTERN::DefaultSettings( bds, (LENGTH_TUNING_MODE) mode ) );
    }

    if( aCmd.contains( "meander" ) )
        readMeanderSettings( aCmd["meander"], *m_tuneSettings );

    GENERATOR_TOOL* genTool = generatorTool();
    PNS::ROUTER*    router = genTool->Router();

    m_worldDirty = true;   // the routing session's world is read again after a tuning edit
    m_finished = false;

    auto preview = [&]( PCB_TUNING_PATTERN* aPattern, bool aStatusOnly )
    {
        m_tunePreview = nlohmann::json::object();

        PNS::MEANDER_PLACER_BASE* placer = dynamic_cast<PNS::MEANDER_PLACER_BASE*>( router->Placer() );

        if( !placer )
            return;

        PNS::MEANDER_PLACER_BASE::TUNING_STATUS status = placer->TuningStatus();

        m_tunePreview["status"] = status == PNS::MEANDER_PLACER_BASE::TOO_SHORT  ? "too_short"
                                  : status == PNS::MEANDER_PLACER_BASE::TOO_LONG ? "too_long"
                                                                                 : "tuned";
        m_tunePreview["statusText"] = utf8( PCB_TUNING_PATTERN::StatusMessage( status ) );
        m_tunePreview["length"] = placer->TuningLengthResult();
        m_tunePreview["delay"] = placer->TuningDelayResult();
        m_tunePreview["hasMeanders"] = placer->HasMeanders();

        if( !aStatusOnly )
        {
            m_iface->EraseView();

            PNS::ITEM_SET tuned = placer->TunedPath();

            for( PNS::ITEM* item : tuned )
                m_iface->DisplayItem( item, -1, false, 0 );

            m_tunePreview["preview"] = m_iface->Preview();
            m_iface->EraseView();
        }
    };

    if( step == "settings" )
    {
        if( m_tunePattern )
        {
            m_tunePattern->ApplyToolSettings( *m_tuneSettings );
            m_tunePattern->EditStart( genTool, m_board, nullptr );
            m_tunePattern->Update( genTool, m_board, nullptr );
            preview( m_tunePattern, false );
        }

        return tuneStatus();
    }

    if( step == "cancel" )
    {
        tuneCancel();
        m_tunePicker = nullptr;
        return tuneStatus();
    }

    if( step == "spacing" || step == "amplitude" )
    {
        if( !m_tunePattern )
            return tuneStatus( false, _( "Select a track to tune first." ) );

        PNS::MEANDER_PLACER_BASE* placer = dynamic_cast<PNS::MEANDER_PLACER_BASE*>( router->Placer() );

        if( placer )
        {
            int sign = aCmd.value( "sign", 1 ) < 0 ? -1 : 1;

            if( step == "spacing" )
            {
                placer->SpacingStep( sign );
                m_tunePattern->SetSpacing( placer->MeanderSettings().m_spacing );
                m_tuneSettings->m_spacing = placer->MeanderSettings().m_spacing;
            }
            else
            {
                placer->AmplitudeStep( sign );
                m_tunePattern->SetMaxAmplitude( placer->MeanderSettings().m_maxAmplitude );
                m_tuneSettings->m_maxAmplitude = placer->MeanderSettings().m_maxAmplitude;
            }

            m_tunePattern->EditStart( genTool, m_board, nullptr );
            m_tunePattern->Update( genTool, m_board, nullptr );
            preview( m_tunePattern, true );
        }

        return tuneStatus();
    }

    if( step == "hover" && !m_tunePattern )
    {
        // The track under the cursor: of the tracks and arcs within reach, the one whose middle
        // is nearest (DRAWING_TOOL's collector, high contrast keeping to the active layer)
        int    threshold = aCmd.value( "threshold", 0 );
        double best = std::numeric_limits<double>::max();

        // Headless callers name what they mean: "net" (a net name) and "layer" (a board layer
        // name) keep the pick to that net's track on that layer.  In a bus stacked over several
        // layers the nearest middle is often another net's track, and the pattern was then laid
        // on (and its length read from) the wrong net.
        std::string  onlyNet = aCmd.value( "net", std::string() );
        PCB_LAYER_ID onlyLayer = UNDEFINED_LAYER;

        if( aCmd.contains( "layer" ) && aCmd["layer"].is_string() )
            onlyLayer = m_board->GetLayerID( wxString::FromUTF8( aCmd["layer"].get<std::string>() ) );

        m_tunePicker = nullptr;

        for( PCB_TRACK* track : m_board->Tracks() )
        {
            if( track->Type() != PCB_TRACE_T && track->Type() != PCB_ARC_T )
                continue;

            if( m_highContrast && !track->IsOnLayer( m_activeLayer ) )
                continue;

            if( !onlyNet.empty() && std::string( track->GetNetname().ToUTF8() ) != onlyNet )
                continue;

            if( onlyLayer != UNDEFINED_LAYER && track->GetLayer() != onlyLayer )
                continue;

            if( !track->HitTest( evt.pos, threshold ) )
                continue;

            VECTOR2I c = track->Type() == PCB_ARC_T ? static_cast<PCB_ARC*>( track )->GetMid() : track->GetCenter();
            double   d = ( evt.pos - c ).SquaredEuclideanNorm();

            if( d < best )
            {
                best = d;
                m_tunePicker = track;
            }
        }

        m_tunePreview = nlohmann::json();

        if( m_tunePicker )
        {
            std::unique_ptr<PCB_TUNING_PATTERN> dummy( PCB_TUNING_PATTERN::CreateNew(
                    genTool, nullptr, m_tunePicker, (LENGTH_TUNING_MODE) m_tuneMode ) );

            dummy->SetPosition( m_tunePicker->GetFocusPosition() );
            dummy->SetEnd( m_tunePicker->GetFocusPosition() );
            dummy->ApplyToolSettings( *m_tuneSettings );
            dummy->EditStart( genTool, m_board, nullptr );
            dummy->Update( genTool, m_board, nullptr );
            preview( dummy.get(), false );
            router->StopRouting();
        }

        return tuneStatus();
    }

    if( step == "start" && !m_tunePattern )
    {
        // A headless caller that already knows the track (Tune Match Group) names it by "id"
        if( aCmd.contains( "id" ) && aCmd["id"].is_string() )
        {
            m_tunePicker = dynamic_cast<PCB_TRACK*>(
                    m_board->ResolveItem( KIID( aCmd["id"].get<std::string>() ), true ) );
        }

        if( !m_tunePicker || !m_board->ResolveItem( m_tunePicker->m_Uuid, true ) )
        {
            m_tunePicker = nullptr;
            return tuneStatus( false, wxS( "Nothing to tune here." ) );
        }

        nlohmann::json replaced = nlohmann::json::array();

        // The patterns already on this stretch.  The one the picked track is part of, and, when the caller says where
        // the stretch ends ("ex", "ey"), every pattern of the net on the layer that begins or ends along it: a second
        // call that starts a little before the old pattern picked the plain track in front of it, the old pattern
        // stayed, and the new one was laid around it (the length came out doubled, or "too short" with no room left).
        std::vector<PCB_TUNING_PATTERN*> olds;
        PCB_TUNING_PATTERN*              own = dynamic_cast<PCB_TUNING_PATTERN*>( m_tunePicker->GetParentGroup() );

        if( own )
            olds.push_back( own );

        if( aCmd.value( "replace", false ) && aCmd.contains( "ex" ) && aCmd.contains( "ey" ) )
        {
            const SEG stretch( evt.pos, VECTOR2I( aCmd.value( "ex", 0 ), aCmd.value( "ey", 0 ) ) );
            const int reach = pcbIUScale.mmToIU( 0.3 );

            for( PCB_GENERATOR* gen : m_board->Generators() )
            {
                PCB_TUNING_PATTERN* pat = dynamic_cast<PCB_TUNING_PATTERN*>( gen );

                if( !pat || pat == own || pat->GetLayer() != m_tunePicker->GetLayer() )
                    continue;

                bool sameNet = false;

                for( EDA_ITEM* member : pat->GetItems() )
                {
                    PCB_TRACK* t = dynamic_cast<PCB_TRACK*>( member );

                    if( t && t->GetNetCode() == m_tunePicker->GetNetCode() )
                    {
                        sameNet = true;
                        break;
                    }
                }

                const SEG base( pat->GetPosition(), pat->GetEnd() );

                if( sameNet && ( stretch.Distance( base.A ) <= reach || stretch.Distance( base.B ) <= reach
                                 || base.Distance( stretch.A ) <= reach || base.Distance( stretch.B ) <= reach ) )
                {
                    olds.push_back( pat );
                }
            }
        }

        if( !olds.empty() )
        {
            // The desktop refuses: a pattern is never laid on a pattern.  With "replace" the
            // stretch is tuned afresh instead: the old pattern is taken out (its track goes back
            // to the base line it was laid on) and the new one starts on that track, so a net
            // that is tuned again never carries two patterns on one stretch.
            if( !aCmd.value( "replace", false ) )
                return tuneStatus( false, _( "Unable to tune segments inside other tuning patterns." ) );

            int          net = m_tunePicker->GetNetCode();
            PCB_LAYER_ID layer = m_tunePicker->GetLayer();

            m_tunePicker = nullptr;

            for( PCB_TUNING_PATTERN* old : olds )
            {
                BOARD_COMMIT commit( m_toolMgr, true, false );

                old->Remove( genTool, m_board, &commit );
                PushHeadlessCommit( m_board, commit, _( "Remove Tuning Pattern" ), SKIP_UNDO, replaced );
                m_worldDirty = true;
                router->SyncWorld();
            }

            // the track of that net now nearest the point (the base line, or what is left of it)
            int best = std::numeric_limits<int>::max();

            for( PCB_TRACK* track : m_board->Tracks() )
            {
                if( ( track->Type() != PCB_TRACE_T && track->Type() != PCB_ARC_T ) || track->GetNetCode() != net
                    || track->GetLayer() != layer || track->GetParentGroup() )
                {
                    continue;
                }

                int      dist = 0;
                VECTOR2I nearest;

                if( track->GetEffectiveShape()->Collide( evt.pos, std::numeric_limits<int>::max() / 2, &dist, &nearest )
                    && dist < best )
                {
                    best = dist;
                    m_tunePicker = track;
                }
            }

            if( !m_tunePicker )
            {
                nlohmann::json out = tuneStatus( false, wxS( "The old tuning pattern was removed, but no track is left here to tune." ) );
                out["changes"] = std::move( replaced );
                return out;
            }
        }

        m_activeLayer = m_tunePicker->GetLayer();
        m_tunePattern = PCB_TUNING_PATTERN::CreateNew( genTool, nullptr, m_tunePicker, (LENGTH_TUNING_MODE) m_tuneMode );
        m_tunePattern->GetSettings().m_signalExtraLength = 0;
        m_tunePattern->GetSettings().m_signalExtraDelay = 0;
        m_tunePattern->ApplyToolSettings( *m_tuneSettings );

        int      dummyDist;
        int      dummyClearance = std::numeric_limits<int>::max() / 2;
        VECTOR2I closestPt;

        if( m_tunePicker->GetEffectiveShape()->Collide( evt.pos, dummyClearance, &dummyDist, &closestPt ) )
        {
            m_tunePattern->SetPosition( closestPt );
            m_tunePattern->SetEnd( closestPt );
        }

        m_tunePreview = nlohmann::json();

        nlohmann::json out = tuneStatus();

        if( !replaced.empty() )
        {
            out["replaced"] = true;
            out["changes"] = std::move( replaced );
        }

        return out;
    }

    if( ( step == "move" || step == "hover" ) && m_tunePattern )
    {
        m_tunePattern->SetEnd( evt.pos );
        m_tunePattern->UpdateSideFromEnd();

        if( m_tunePattern->GetPosition() != m_tunePattern->GetEnd() )
        {
            m_tunePattern->EditStart( genTool, m_board, nullptr );
            m_tunePattern->Update( genTool, m_board, nullptr );
            preview( m_tunePattern, false );
        }

        return tuneStatus();
    }

    if( step == "fix" && m_tunePattern )
    {
        if( evt.hasPos )
        {
            m_tunePattern->SetEnd( evt.pos );
            m_tunePattern->UpdateSideFromEnd();
        }

        BOARD_COMMIT   commit( m_toolMgr, true, false );
        nlohmann::json changes = nlohmann::json::array();
        wxString       error;
        bool           ungrouped = false;

        m_tunePattern->EditStart( genTool, m_board, &commit );

        bool updated = m_tunePattern->Update( genTool, m_board, &commit );
        auto* placer = dynamic_cast<PNS::MEANDER_PLACER_BASE*>( router->Placer() );

        if( updated && placer && !placer->HasMeanders() )
        {
            // A pattern without meanders would be an invisible group around a plain track
            PNS::MEANDER_PLACER_BASE::TUNING_STATUS status = placer->TuningStatus();
            // EditStart added a new pattern to the commit, and reverting the commit deletes what
            // it added: deleting the pattern again here freed it twice (a diff pair tuned to a
            // length it already had trapped the engine, and every later command with it)
            bool ownedByCommit = m_tunePattern->IsNew();

            m_tunePattern->EditCancel( genTool, m_board, &commit );
            commit.Revert();
            router->SyncWorld();

            std::set<BOARD_ITEM*> routerItems;

            for( const GENERATOR_PNS_CHANGES& pnsChanges : genTool->GetRouterChanges() )
                routerItems.insert( pnsChanges.addedItems.begin(), pnsChanges.addedItems.end() );

            genTool->ClearRouterChanges();

            for( BOARD_ITEM* item : routerItems )
                delete item;

            if( !ownedByCommit )
                delete m_tunePattern;
            error = wxString::Format( _( "No tuning pattern added: no meanders were needed or would fit (%s)." ),
                                      PCB_TUNING_PATTERN::StatusMessage( status ) );
        }
        else
        {
            bool isNew = m_tunePattern->IsNew();

            m_tunePattern->EditFinish( genTool, m_board, &commit );

            // EditFinish groups the router's new tracks that lie inside the pattern's outline; on
            // some pairs (ends offset between the two lines) the outline misses them all and the
            // pattern is left empty.  The file format drops an empty pattern (a "ghost"), so the
            // change came out as an empty fragment the document could not apply.  The meanders
            // are kept as plain tracks and the empty pattern is not committed.
            if( m_tunePattern->GetItems().empty() && isNew )
            {
                commit.Unstage( m_tunePattern, nullptr );
                ungrouped = true;
            }

            PushHeadlessCommit( m_board, commit, _( "Tune" ), SKIP_UNDO, changes );
        }

        m_tunePattern = nullptr;
        m_tunePicker = nullptr;
        m_tunePreview = nlohmann::json();
        m_finished = true;

        nlohmann::json out = tuneStatus( error.IsEmpty(), error );

        if( !changes.empty() )
            out["changes"] = std::move( changes );

        if( ungrouped )
            out["ungrouped"] = true;

        return out;
    }

    return tuneStatus( false, wxString::Format( wxS( "Unknown tuning step '%s'." ), wxString::FromUTF8( step ) ) );
}


/**
 * Regenerate generators (GENERATOR_TOOL::RegenerateItem, which the desktop runs when the copper
 * under a tuning pattern changed): { ids } or { all: true }.  Answered with the wire changes.
 */
nlohmann::json PNS_HEADLESS_SESSION::regenerate( const nlohmann::json& aCmd )
{
    if( Active() )
        return status( false, wxS( "A route is in progress." ) );

    GENERATOR_TOOL*              genTool = generatorTool();
    std::vector<PCB_GENERATOR*>  generators;

    if( aCmd.value( "all", false ) )
    {
        for( PCB_GENERATOR* gen : m_board->Generators() )
            generators.push_back( gen );
    }
    else if( aCmd.contains( "ids" ) && aCmd["ids"].is_array() )
    {
        for( const nlohmann::json& id : aCmd["ids"] )
        {
            if( !id.is_string() )
                continue;

            if( PCB_GENERATOR* gen = dynamic_cast<PCB_GENERATOR*>( m_board->ResolveItem( KIID( id.get<std::string>() ), true ) ) )
                generators.push_back( gen );
        }
    }

    nlohmann::json changes = nlohmann::json::array();

    for( PCB_GENERATOR* gen : generators )
    {
        BOARD_COMMIT commit( m_toolMgr, true, false );

        gen->EditStart( genTool, m_board, &commit );
        gen->Update( genTool, m_board, &commit );
        gen->EditFinish( genTool, m_board, &commit );
        PushHeadlessCommit( m_board, commit, _( "Regenerate" ), SKIP_UNDO, changes );
    }

    m_worldDirty = true;

    nlohmann::json out = status();
    out["regenerated"] = (int) generators.size();

    if( !changes.empty() )
        out["changes"] = std::move( changes );

    return out;
}


/// "trace": true writes the router's own debug messages to stderr (where it shoves, what it
/// collides with), to compare two builds step by step.
class TRACE_DECORATOR : public PNS::DEBUG_DECORATOR
{
public:
    void Message( const wxString& aMsg, const SRC_LOCATION_INFO& aSrcLoc = SRC_LOCATION_INFO() ) override
    {
        fprintf( stderr, "PNS %s:%d %s\n", aSrcLoc.funcName.c_str(), aSrcLoc.line, (const char*) aMsg.utf8_str() );
    }

    void BeginGroup( const wxString& aName, int aLevel = 0,
                     const SRC_LOCATION_INFO& aSrcLoc = SRC_LOCATION_INFO() ) override
    {
        fprintf( stderr, "PNS %s:%d [%s]\n", aSrcLoc.funcName.c_str(), aSrcLoc.line,
                 (const char*) aName.utf8_str() );
    }
};


nlohmann::json PNS_HEADLESS_SESSION::Run( const nlohmann::json& aCmd )
{
    if( !aCmd.is_object() )
        return { { "ok", false }, { "error", "not a command" } };

    if( aCmd.contains( "trace" ) )
    {
        TRACE_DECORATOR* trace = new TRACE_DECORATOR();

        trace->SetDebugEnabled( aCmd["trace"].get<bool>() );
        delete m_iface->GetDebugDecorator();
        m_iface->SetDebugDecorator( trace );
    }

    if( aCmd.contains( "settings" ) )
        applySettings( aCmd["settings"] );

    if( aCmd.contains( "editor" ) )
        applyEditor( aCmd["editor"] );

    std::string op = aCmd.value( "op", std::string() );
    EVENT       evt = readEvent( aCmd );

    m_finished = false;

    if( op == "config" )
        return status();

    if( op == "start" )
        return start( aCmd );

    if( op == "drag" )
        return drag( aCmd );

    if( op == "path" )
        return path( aCmd );

    if( op == "routeSelected" )
        return routeSelected( aCmd );

    if( op == "tune" )
        return tune( aCmd );

    if( op == "regenerate" )
        return regenerate( aCmd );

    if( op == "teardrops" )
    {
        // Edit > Teardrops on the whole board: { how: "rebuild" | "remove" }
        if( Active() )
            return status( false, wxS( "A route is in progress." ) );

        nlohmann::json changes = nlohmann::json::array();
        RebuildTeardrops( m_board, m_toolMgr, aCmd.value( "how", std::string( "rebuild" ) ), changes );
        m_worldDirty = true;

        nlohmann::json out = status();
        out["changes"] = std::move( changes );
        return out;
    }

    if( op == "hover" )
    {
        // MainLoop's motion: the start item under the cursor and where the cursor snaps
        if( m_router->RoutingInProgress() )
            return status( false, wxS( "A route is in progress." ) );

        syncWorld();
        m_router->SetMode( aCmd.value( "mode", std::string( "single" ) ) == "diffpair" ? PNS::PNS_MODE_ROUTE_DIFF_PAIR
                                                                                    : PNS::PNS_MODE_ROUTE_SINGLE );
        updateStartItem( evt, aCmd.value( "ignorePads", false ) );
        return status();
    }

    if( op == "sync" )
    {
        // Rebuild the router's world now (the host is idle)
        syncWorld();
        return status();
    }

    if( !m_router->RoutingInProgress() )
    {
        // ROUTER_TOOL drops a cancel, a stray motion or an undo with nothing going (the host may send one after the
        // route or drag has already ended): it is no error and the desktop shows nothing
        if( op == "cancel" || op == "move" || op == "undo" || op == "refresh" )
            return status();

        return status( false, wxS( "No route is in progress." ) );
    }

    if( m_dragging )
    {
        // ROUTER_TOOL::performDragging's loop
        if( op == "move" )
        {
            updateEndItem( evt );
            m_router->Move( m_endSnapPoint, m_endItem );
        }
        else if( op == "fix" || op == "finish" )
        {
            updateEndItem( evt );
            m_router->Move( m_endSnapPoint, m_endItem );

            // Ctrl + click commits a drag that violates DRC
            if( m_router->FixRoute( m_endSnapPoint, m_endItem, false, evt.ctrl ) )
                endRouting();
        }
        else if( op == "cancel" || op == "undo" )
        {
            endRouting();
        }
        else
        {
            return status( false, wxS( "Not while dragging." ) );
        }

        return status();
    }

    // ROUTER_TOOL::performRouting's loop, one event per command
    wxString error;

    if( op == "move" )
    {
        updateEndItem( evt );
        m_router->Move( m_endSnapPoint, m_endItem );
    }
    else if( op == "undo" )
    {
        if( std::optional<VECTOR2I> last = m_router->UndoLastSegment() )
        {
            evt.pos = last.value();
            evt.hasPos = true;
        }

        updateEndItem( evt );
        m_router->Move( m_endSnapPoint, m_endItem );
    }
    else if( op == "attemptFinish" )
    {
        if( m_router->Finish() )
        {
            endRouting();
        }
        else
        {
            m_iface->SetCommitFlags( 0 );
            m_endSnapPoint = m_router->Placer()->CurrentEnd();
        }
    }
    else if( op == "continue" )
    {
        if( m_router->ContinueFromEnd( &m_startItem ) )
        {
            syncActiveLayer();
            m_startSnapPoint = m_router->Placer()->CurrentStart();
            evt.pos = m_router->Placer()->CurrentEnd();
            evt.hasPos = true;
            updateEndItem( evt );
        }
        else
        {
            error = m_router->FailureReason();
        }
    }
    else if( op == "fix" )
    {
        updateEndItem( evt );
        bool needLayerSwitch = m_router->IsPlacingVia();

        if( m_router->FixRoute( m_endSnapPoint, m_endItem, false, false ) )
        {
            endRouting();
        }
        else
        {
            if( needLayerSwitch )
                switchLayerOnViaPlacement();
            else
                updateSizesAfterRouterEvent( m_router->GetCurrentLayer(), m_endSnapPoint );

            // Synchronize the indicated layer
            syncActiveLayer();

            updateEndItem( evt );
            m_router->Move( m_endSnapPoint, m_endItem );
            m_startItem = nullptr;
        }
    }
    else if( op == "finish" )
    {
        // A double click / End: fix what is there and stop
        updateEndItem( evt );
        m_router->Move( m_endSnapPoint, m_endItem );
        m_router->FixRoute( m_endSnapPoint, m_endItem, true, false );
        endRouting();
    }
    else if( op == "posture" )
    {
        m_router->FlipPosture();
        updateEndItem( evt );
        m_router->Move( m_endSnapPoint, m_endItem ); // refresh
    }
    else if( op == "via" )
    {
        // ROUTER_TOOL::onViaCommand
        if( !m_router->IsPlacingVia() )
        {
            handleLayerSwitch( aCmd, true, evt, error );
        }
        else
        {
            m_router->ToggleViaPlacement();
            syncActiveLayer();
            updateEndItem( evt );
            m_router->Move( m_endSnapPoint, m_endItem );
        }
    }
    else if( op == "layer" )
    {
        // ROUTER_TOOL::onLayerCommand
        handleLayerSwitch( aCmd, false, evt, error );
        syncActiveLayer();
    }
    else if( op == "sizes" )
    {
        // ROUTER_TOOL::onTrackViaSizeChanged: the toolbar selection changed mid-route
        PNS::SIZES_SETTINGS sizes( m_router->Sizes() );

        if( !m_router->GetCurrentNets().empty() )
            m_iface->ImportSizes( sizes, m_startItem, m_router->GetCurrentNets()[0], VECTOR2D() );

        m_router->UpdateSizes( sizes );
        updateEndItem( evt );
        m_router->Move( m_endSnapPoint, m_endItem );
    }
    else if( op == "refresh" )
    {
        // A settings change mid-route (mode, corner style): place the head again
        updateEndItem( evt );
        m_router->Move( m_endSnapPoint, m_endItem );
    }
    else if( op == "cancel" )
    {
        m_router->AbortPlacement();
        endRouting();
    }
    else
    {
        return status( false, wxString::Format( wxS( "Unknown command '%s'." ), wxString::FromUTF8( op ) ) );
    }

    return status( error.IsEmpty(), error );
}
