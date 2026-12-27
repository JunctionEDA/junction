/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 2
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#pragma once

#include <memory>

#include <tools/sch_tool_base.h>

class SCH_EDIT_FRAME;
class SCH_ITEM;
class SCH_LINE;
class SCH_PIN;
class SCH_SYMBOL;
#include "sim_live_overlay.h"
class SIM_LIVE_PANE;
class wxAuiManagerEvent;


/**
 * The schematic editor's Simulate mode.
 *
 * Inspect > Simulate docks the Simulation pane and makes the canvas a probe: hovering shows
 * the net voltage and the current in each wire segment of the hovered net, clicking adds
 * V(net), I(pin), the current of a segment (Alt- or Shift-click) or P(part) to the plot.
 * Esc leaves probing (the pane stays); the action again, or closing the pane, ends the mode.
 */
class SIM_LIVE_TOOL : public SCH_TOOL_BASE<SCH_EDIT_FRAME>
{
public:
    SIM_LIVE_TOOL();
    ~SIM_LIVE_TOOL() override;

    bool Init() override;
    void Reset( RESET_REASON aReason ) override;

    int Simulate( const TOOL_EVENT& aEvent );

    bool IsPaneShown() const;

private:
    void setTransitions() override;

    struct HIT
    {
        SCH_ITEM*   item = nullptr;
        SCH_PIN*    pin = nullptr;
        SCH_SYMBOL* symbol = nullptr; ///< The part under the cursor (body or pin)
        SCH_LINE*   wire = nullptr;
        wxString    net; ///< Empty for a body or a bus
    };

    SIM_LIVE_PANE* ensurePane();
    void           showPane( bool aShow );
    void           onPaneClose( wxAuiManagerEvent& aEvent );

    HIT  hitTest( const VECTOR2I& aPos );
    void onHover( const VECTOR2I& aPos );
    void onClick( const VECTOR2I& aPos, bool aSegment );
    void refreshCanvas();

    /// Every net's wire currents and voltage on the sheet at the cursor (cached per run, cursor and sheet).
    void allNets( std::vector<SIM_LIVE_OVERLAY::SEGMENT>& aSegments, std::vector<SIM_LIVE_OVERLAY::TAG>& aTags );
    void updateEstimatedOutlines();
    void clearOverlay();

    /// "~" when the part's model was estimated.
    wxString approx( const wxString& aRef ) const;
    bool     netHasEstimate( const wxString& aNet ) const;

    SIM_LIVE_PANE*                    m_pane;
    std::unique_ptr<SIM_LIVE_OVERLAY> m_overlay;
    bool                              m_probing;
    bool                              m_hasPos;
    VECTOR2I                          m_lastPos;

    std::vector<SIM_LIVE_OVERLAY::SEGMENT> m_allSegments;
    std::vector<SIM_LIVE_OVERLAY::TAG>     m_allTags;
    int                                    m_allIndex = -1; ///< cursor index m_all* are for; -1 = stale
    KIID_PATH                              m_allSheet;
};
