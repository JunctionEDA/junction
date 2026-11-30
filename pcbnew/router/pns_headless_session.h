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

#pragma once

#include <map>
#include <memory>
#include <set>
#include <vector>

#include <board_connected_item.h>
#include <eda_units.h>
#include <kiid.h>
#include <layer_ids.h>
#include <lset.h>
#include <math/vector2d.h>
#include <nlohmann/json.hpp>
#include <wx/string.h>

#include "pns_kicad_iface.h"

class BOARD;
class BOARD_COMMIT;
class BOARD_ITEM;
class GENERATOR_TOOL;
class PCB_TUNING_PATTERN;
class ZONE;
class PCB_GRID_HELPER;
class TOOL_MANAGER;

namespace PNS
{
class ITEM;
class MEANDER_SETTINGS;
class ROUTER;
class ROUTING_SETTINGS;
}


/// The board's teardrop zones by id, to report what a push rebuilt (ReportTeardrops).
std::map<KIID, ZONE*> SnapshotTeardrops( BOARD* aBoard );

/// The teardrops added and removed since aBefore as wire changes (ids in aSeen are skipped and
/// added to it); removed teardrops are freed.
void ReportTeardrops( BOARD* aBoard, const std::map<KIID, ZONE*>& aBefore, std::set<KIID>& aSeen,
                      nlohmann::json& aChanges );

/// Teardrops on the whole board (Edit > Teardrops): "rebuild" (TEARDROP_MANAGER::UpdateTeardrops,
/// forceFullUpdate) or "remove"; the teardrops added and removed go to aChanges.
void RebuildTeardrops( BOARD* aBoard, TOOL_MANAGER* aToolMgr, const std::string& aOp, nlohmann::json& aChanges );

/// Push a commit on a headless board and add what it did to aChanges as wire changes.
void PushHeadlessCommit( BOARD* aBoard, BOARD_COMMIT& aCommit, const wxString& aMessage, int aFlags,
                         nlohmann::json& aChanges );


/**
 * The router's board interface for a host without a frame, a view or tools: the wasm engine
 * (pcbnew/wasm_engine) and command-line tests.
 *
 * It is PNS_KICAD_IFACE with the view taken out.  What the desktop draws in the canvas is
 * recorded as JSON for the host to draw, and a routing commit is pushed through a BOARD_COMMIT
 * on a bare TOOL_MANAGER and reported as the collaboration protocol's wire changes, so the
 * host's document takes it the way it takes any edit.  The board items themselves are made by
 * PNS_KICAD_IFACE (createBoardItem / modifyBoardItem / Commit), the code the desktop runs.
 */
class PNS_HEADLESS_IFACE : public PNS_KICAD_IFACE
{
public:
    PNS_HEADLESS_IFACE( BOARD* aBoard, TOOL_MANAGER* aToolMgr );
    ~PNS_HEADLESS_IFACE() override;

    void EraseView() override;
    bool IsAnyLayerVisible( const PNS_LAYER_RANGE& aLayer ) const override;
    bool IsItemVisible( const PNS::ITEM* aItem ) const override;
    void HideItem( PNS::ITEM* aItem ) override;
    void DisplayItem( const PNS::ITEM* aItem, int aClearance, bool aEdit = false, int aFlags = 0 ) override;
    void DisplayPathLine( const SHAPE_LINE_CHAIN& aLine, int aImportance ) override;
    void DisplayRatline( const SHAPE_LINE_CHAIN& aRatline, PNS::NET_HANDLE aNet ) override;
    EDA_UNITS GetUnits() const override { return EDA_UNITS::MM; }

    /// The layers shown in the host's canvas (all copper by default).
    void SetVisibleLayers( const LSET& aLayers ) { m_visibleLayers = aLayers; }

    /// High contrast: only items on this layer can be picked.  UNDEFINED_LAYER is off.
    void SetHighContrastLayer( PCB_LAYER_ID aLayer ) { m_highContrastLayer = aLayer; }

    /// What the router shows now: { items: [...], hidden: [ids] }.
    nlohmann::json Preview() const;

    /// The wire changes of the commits pushed since the last call, in order.
    nlohmann::json TakeChanges();

protected:
    EDA_GROUP* enteredGroup() const override { return nullptr; }
    void       pushCommit() override;

private:
    TOOL_MANAGER*         m_toolMgr;
    LSET                  m_visibleLayers;
    PCB_LAYER_ID          m_highContrastLayer;
    nlohmann::json        m_items;
    std::set<std::string> m_hidden;
    nlohmann::json        m_changes;
};


/**
 * One interactive routing session without an event loop: ROUTER_TOOL's control flow as calls.
 *
 * The desktop's ROUTER_TOOL runs the router from a coroutine that waits for tool events; a host
 * without coroutines (WebAssembly) cannot run it.  This class holds the same steps
 * (TOOL_BASE::pickSingleItem / updateStartItem / updateEndItem / snapToItem, and ROUTER_TOOL's
 * prepareInteractive / performRouting / handleLayerSwitch / updateSizesAfterRouterEvent /
 * performDragging / finishInteractive), each event of the loop being one command, with the
 * frame's state (active layer, layer pair, grid, magnetic snapping, the track and via size
 * selection) handed in by the host.
 *
 * Commands and answers are JSON; lengths are internal units (nm) and layers are names.
 */
class PNS_HEADLESS_SESSION
{
public:
    PNS_HEADLESS_SESSION( BOARD* aBoard, TOOL_MANAGER* aToolMgr );
    ~PNS_HEADLESS_SESSION();

    /// Routing or dragging is in progress.
    bool Active() const;

    /// The board was edited outside the router: its world is rebuilt before the next start.
    void BoardChanged() { m_worldDirty = true; }

    /// A tuning pattern is being placed (between the first click and the second).
    bool Tuning() const { return m_tunePattern != nullptr; }

    /**
     * Run one command: { op, x, y, ... } plus optional "settings" (ROUTING_SETTINGS by its
     * parameter names) and "editor" (the frame state).  See the .cpp for each op.
     */
    nlohmann::json Run( const nlohmann::json& aCmd );

private:
    struct EVENT
    {
        VECTOR2I pos;
        bool     hasPos = false;
        bool     shift = false;
        bool     ctrl = false;
        bool     noGrid = false;
    };

    EVENT readEvent( const nlohmann::json& aCmd ) const;
    void  applySettings( const nlohmann::json& aSettings );
    void  applyEditor( const nlohmann::json& aEditor );
    void  syncWorld();

    PNS::ITEM* pickSingleItem( const VECTOR2I& aWhere, PNS::NET_HANDLE aNet = nullptr, int aLayer = -1,
                               bool aIgnorePads = false );
    bool       checkSnap( PNS::ITEM* aItem );
    VECTOR2I   snapToItem( PNS::ITEM* aItem, const VECTOR2I& aP );
    void       updateStartItem( const EVENT& aEvent, bool aIgnorePads = false );
    void       updateEndItem( const EVENT& aEvent );

    PCB_LAYER_ID getStartLayer() const;
    void         updateSizesAfterRouterEvent( int aTargetLayer, const VECTOR2I& aPos );
    void         switchLayerOnViaPlacement();
    void         syncActiveLayer();
    bool         prepareInteractive( const VECTOR2I& aStartPosition, wxString& aError );
    void         finishInteractive();
    bool         handleLayerSwitch( const nlohmann::json& aCmd, bool aForceVia, const EVENT& aEvent,
                                    wxString& aError );

    nlohmann::json start( const nlohmann::json& aCmd );
    nlohmann::json drag( const nlohmann::json& aCmd );
    nlohmann::json path( const nlohmann::json& aCmd );
    nlohmann::json routeSelected( const nlohmann::json& aCmd );
    nlohmann::json tune( const nlohmann::json& aCmd );
    nlohmann::json regenerate( const nlohmann::json& aCmd );
    nlohmann::json tuneStatus( bool aOk = true, const wxString& aError = wxEmptyString );
    void           tuneCancel();
    GENERATOR_TOOL* generatorTool();
    nlohmann::json status( bool aOk = true, const wxString& aError = wxEmptyString );
    void           endRouting();

    BOARD*                                  m_board;
    std::unique_ptr<PNS_HEADLESS_IFACE>     m_iface;
    std::unique_ptr<PNS::ROUTER>            m_router;
    std::unique_ptr<PNS::ROUTING_SETTINGS>  m_settings;
    std::unique_ptr<PCB_GRID_HELPER>        m_gridHelper;

    bool         m_worldDirty;
    PNS::ITEM*   m_startItem;
    VECTOR2I     m_startSnapPoint;
    PNS::ITEM*   m_endItem;
    VECTOR2I     m_endSnapPoint;

    // The frame's state
    PCB_LAYER_ID m_activeLayer;
    PCB_LAYER_ID m_originalActiveLayer;
    PCB_LAYER_ID m_routeLayerTop;
    PCB_LAYER_ID m_routeLayerBottom;
    bool         m_highContrast;
    bool         m_gridSnapping;
    bool         m_magneticPads;
    bool         m_magneticTracks;
    bool         m_dragging;
    bool         m_finished;   ///< the last command ended the route

    // DRAWING_TOOL::PlaceTuningPattern's state
    TOOL_MANAGER*                          m_toolMgr;
    GENERATOR_TOOL*                        m_genTool;
    PCB_TUNING_PATTERN*                    m_tunePattern;
    BOARD_CONNECTED_ITEM*                  m_tunePicker;
    int                                    m_tuneMode;       ///< LENGTH_TUNING_MODE
    std::unique_ptr<PNS::MEANDER_SETTINGS> m_tuneSettings;   ///< the tool's meanderSettings
    nlohmann::json                         m_tunePreview;
};
