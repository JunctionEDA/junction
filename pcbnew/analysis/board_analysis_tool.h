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

#pragma once

#include <memory>

#include <tools/pcb_tool_base.h>

class LIVE_DRC;

/**
 * Opens the board analyses (Inspect > Power Integrity..., Inspect > Thermal Map...).  Each dialog is modeless and
 * there is one of each per frame: asking again brings the open one forward.
 */
class BOARD_ANALYSIS_TOOL : public PCB_TOOL_BASE
{
public:
    BOARD_ANALYSIS_TOOL();
    ~BOARD_ANALYSIS_TOOL() override;

    bool Init() override;
    void Reset( RESET_REASON aReason ) override;

    int SignalIntegrity( const TOOL_EVENT& aEvent );
    int PowerIntegrity( const TOOL_EVENT& aEvent );
    int ThermalMap( const TOOL_EVENT& aEvent );
    int Thermal3d( const TOOL_EVENT& aEvent );
    int EmSimulation( const TOOL_EVENT& aEvent );
    int ManufacturingChecks( const TOOL_EVENT& aEvent );
    int ClearanceMatrix( const TOOL_EVENT& aEvent );
    int OffGridItems( const TOOL_EVENT& aEvent );
    int AlignToGrid( const TOOL_EVENT& aEvent );
    int ReliabilityAnalysis( const TOOL_EVENT& aEvent );
    int RoutePlanner( const TOOL_EVENT& aEvent );
    int MainPathView( const TOOL_EVENT& aEvent );
    int DesignRuleSets( const TOOL_EVENT& aEvent );
    int LibraryDrift( const TOOL_EVENT& aEvent );
    int ToggleLiveDrc( const TOOL_EVENT& aEvent );
    int PrintedElectronics( const TOOL_EVENT& aEvent );
    int ConstraintManager( const TOOL_EVENT& aEvent );
    int Requirements( const TOOL_EVENT& aEvent );
    int VendorBom( const TOOL_EVENT& aEvent );          ///< Tools > Bill of Materials with Vendor Prices...
    int VendorLibraries( const TOOL_EVENT& aEvent );    ///< Tools > Part Libraries...
    int BodyClearance( const TOOL_EVENT& aEvent );
    int ArInspect( const TOOL_EVENT& aEvent );
    /// Inspect > Analyze Point and the canvas's right-click Analyze Point: the Point Analysis pane at that point
    int AnalyzePoint( const TOOL_EVENT& aEvent );
    int TestpointManager( const TOOL_EVENT& aEvent );

    /// Tools > Enclosure from Board... (dialog_enclosure.cpp)
    int EnclosureFromBoard( const TOOL_EVENT& aEvent );
    /// Tools > Reuse Past Layout... (dialog_layout_reuse.cpp)
    int ReuseLayout( const TOOL_EVENT& aEvent );
    int LayoutCandidates( const TOOL_EVENT& aEvent );

    /// The board was saved: the design assertions of its online project are measured and kept with the
    /// requirements, and the info bar says so when one fails (design_assertions.cpp).
    void AssertionsAfterSave();
    int Panelize( const TOOL_EVENT& aEvent );              ///< File > Fabrication Outputs > Panelize...
    int AlignHolesToCentres( const TOOL_EVENT& aEvent );   ///< Edit > Align Vias and Holes to Part Centres
    int OptimizeSwaps( const TOOL_EVENT& aEvent );
    int AutoplaceFootprints( const TOOL_EVENT& aEvent );

private:
    void setTransitions() override;

    std::unique_ptr<LIVE_DRC> m_liveDrc;   ///< Inspect > Live DRC
};
