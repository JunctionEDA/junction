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

#include "board_analysis_tool.h"
#include "dialog_board_analysis.h"
#include "dialog_em_simulation.h"
#include "dialog_inspect_checks.h"
#include "dialog_inspect_more.h"
#include "dialog_constraint_manager.h"
#include <collab/dialog_requirements.h>
#include <footprint.h>
#include "dialog_body_clearance.h"
#include "dialog_ar_inspect.h"
#include "dialog_tools_menu.h"
#include "collab/pcb_collab_tool.h"
#include "off_grid.h"

#include <board_commit.h>
#include <gal/graphics_abstraction_layer.h>
#include <pcb_draw_panel_gal.h>
#include <tools/pcb_selection_tool.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <wx/msgdlg.h>

#include <pcb_edit_frame.h>
#include <tools/pcb_actions.h>


BOARD_ANALYSIS_TOOL::BOARD_ANALYSIS_TOOL() : PCB_TOOL_BASE( "pcbnew.BoardAnalysis" )
{
}


BOARD_ANALYSIS_TOOL::~BOARD_ANALYSIS_TOOL() = default;


void BOARD_ANALYSIS_TOOL::Reset( RESET_REASON aReason )
{
    PCB_EDIT_FRAME* frame = dynamic_cast<PCB_EDIT_FRAME*>( getEditFrame<PCB_BASE_FRAME>() );

    if( !frame )
        return;

    if( !m_liveDrc )
        m_liveDrc = std::make_unique<LIVE_DRC>( frame );

    // a new board: follow it (the old one's live markers went with it)
    m_liveDrc->Attach();
}


template <class DIALOG>
static void showOne( PCB_EDIT_FRAME* aFrame, const wxString& aName )
{
    if( wxWindow* open = wxWindow::FindWindowByName( aName, aFrame ) )
    {
        open->Show();
        open->Raise();
        return;
    }

    DIALOG* dlg = new DIALOG( aFrame );
    dlg->SetName( aName );
    dlg->Show( true );
}


int BOARD_ANALYSIS_TOOL::SignalIntegrity( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_SIGNAL_INTEGRITY>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionSignalIntegrity" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::PowerIntegrity( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_POWER_INTEGRITY>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionPowerIntegrity" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ThermalMap( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_THERMAL_MAP>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionThermalMap" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::EmSimulation( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_EM_SIMULATION>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionEmSimulation" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ManufacturingChecks( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_MANUFACTURING_CHECKS>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionManufacturingChecks" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ClearanceMatrix( const TOOL_EVENT& aEvent )
{
    DIALOG_CLEARANCE_MATRIX dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::OffGridItems( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_OFF_GRID>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionOffGridItems" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ReliabilityAnalysis( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_RELIABILITY>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionReliability" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::AlignToGrid( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*     frame = getEditFrame<PCB_EDIT_FRAME>();
    PCB_SELECTION_TOOL* selTool = m_toolMgr->GetTool<PCB_SELECTION_TOOL>();
    PCB_SELECTION&      sel = selTool->GetSelection();

    if( sel.Empty() )
    {
        frame->ShowInfoBarMsg( _( "Select the items to put on the grid first." ) );
        return 0;
    }

    std::vector<BOARD_ITEM*> items;

    for( EDA_ITEM* it : sel )
    {
        if( it->IsBOARD_ITEM() )
            items.push_back( static_cast<BOARD_ITEM*>( it ) );
    }

    VECTOR2D            grid = frame->GetCanvas()->GetGAL()->GetGridSize();
    ANALYSIS::GRID_SPEC spec;
    spec.gx = grid.x / 1e6;
    spec.gy = ( grid.y > 0 ? grid.y : grid.x ) / 1e6;

    BOARD_COMMIT commit( frame );
    int          n = 0;

    try
    {
        n = ANALYSIS::AlignToGrid( frame->GetBoard(), items, spec,
                                   [&]( BOARD_ITEM* aItem ) { commit.Modify( aItem ); } );
    }
    catch( const ANALYSIS::ANALYSIS_ERROR& e )
    {
        frame->ShowInfoBarError( wxString::FromUTF8( e.what() ) );
        return 0;
    }

    if( n )
        commit.Push( _( "Align to Grid" ) );

    return 0;
}


int BOARD_ANALYSIS_TOOL::DesignRuleSets( const TOOL_EVENT& aEvent )
{
    DIALOG_RULE_SETS dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::LibraryDrift( const TOOL_EVENT& aEvent )
{
    DIALOG_LIBRARY_DRIFT dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::ToggleLiveDrc( const TOOL_EVENT& aEvent )
{
    if( !m_liveDrc )
        m_liveDrc = std::make_unique<LIVE_DRC>( getEditFrame<PCB_EDIT_FRAME>() );

    m_liveDrc->Toggle();
    return 0;
}


int BOARD_ANALYSIS_TOOL::PrintedElectronics( const TOOL_EVENT& aEvent )
{
    DIALOG_PRINTED_ELECTRONICS dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::TestpointManager( const TOOL_EVENT& aEvent )
{
    DIALOG_TESTPOINT_MANAGER dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::OptimizeSwaps( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*  frame = getEditFrame<PCB_EDIT_FRAME>();
    DIALOG_PIN_SWAPS dlg( frame );

    if( dlg.ShowModal() != wxID_OK || !dlg.Applied() )
        return 0;

    // the schematic follows: Update Schematic from PCB shows every change first
    wxString msg = wxString::Format( _( "%d pads changed net on the board. Update the schematic now so its pins carry "
                                        "the same nets? Update Schematic from PCB shows every change first (keep "
                                        "\"Net names\" and the pin and unit swap options ticked)." ),
                                     dlg.Applied() );

    if( wxMessageBox( msg, _( "Optimize Pin and Gate Swaps" ), wxYES_NO | wxICON_QUESTION, frame ) == wxYES )
        m_toolMgr->RunAction( ACTIONS::updateSchematicFromPcb );

    return 0;
}


int BOARD_ANALYSIS_TOOL::AutoplaceFootprints( const TOOL_EVENT& aEvent )
{
    DIALOG_AUTOPLACE dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::ConstraintManager( const TOOL_EVENT& aEvent )
{
    DIALOG_CONSTRAINT_MANAGER::Open( getEditFrame<PCB_EDIT_FRAME>() );
    return 0;
}


int BOARD_ANALYSIS_TOOL::Requirements( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*  frame = getEditFrame<PCB_EDIT_FRAME>();
    PCB_COLLAB_TOOL* collab = m_toolMgr->GetTool<PCB_COLLAB_TOOL>();
    wxString         project = collab ? collab->ProjectId() : wxString();

    if( project.IsEmpty() )
    {
        wxMessageBox( _( "Requirements are kept for an online project. Open the board from Online Projects (or "
                         "share it) to keep its requirements." ),
                      _( "Requirements" ), wxOK | wxICON_INFORMATION, frame );
        return 0;
    }

    REQUIREMENTS_HOST host;
    host.selectedRefs = [frame]()
    {
        std::vector<wxString> refs;

        for( EDA_ITEM* it : frame->GetCurrentSelection() )
        {
            FOOTPRINT* fp = it->Type() == PCB_FOOTPRINT_T ? static_cast<FOOTPRINT*>( it )
                                                          : dynamic_cast<FOOTPRINT*>( it->GetParent() );

            if( fp && !fp->GetReference().IsEmpty() )
                refs.push_back( fp->GetReference() );
        }

        return refs;
    };
    host.showRefs = [frame]( const std::set<wxString>& aRefs )
    {
        EDA_ITEMS items;

        for( FOOTPRINT* fp : frame->GetBoard()->Footprints() )
        {
            if( aRefs.count( fp->GetReference() ) )
                items.push_back( fp );
        }

        frame->GetToolManager()->RunAction( ACTIONS::selectionClear );

        if( !items.empty() )
            frame->GetToolManager()->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );
    };

    DIALOG_REQUIREMENTS dlg( frame, project, host );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::BodyClearance( const TOOL_EVENT& aEvent )
{
    DIALOG_BODY_CLEARANCE::Open( getEditFrame<PCB_EDIT_FRAME>() );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ArInspect( const TOOL_EVENT& aEvent )
{
    DIALOG_AR_INSPECT::Toggle( getEditFrame<PCB_EDIT_FRAME>() );
    return 0;
}


void BOARD_ANALYSIS_TOOL::setTransitions()
{
    Go( &BOARD_ANALYSIS_TOOL::SignalIntegrity, PCB_ACTIONS::signalIntegrity.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::PowerIntegrity, PCB_ACTIONS::powerIntegrity.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ThermalMap, PCB_ACTIONS::thermalMap.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::EmSimulation, PCB_ACTIONS::emSimulation.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ManufacturingChecks, PCB_ACTIONS::manufacturingChecks.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ClearanceMatrix, PCB_ACTIONS::clearanceMatrix.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::OffGridItems, PCB_ACTIONS::offGridItems.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::AlignToGrid, PCB_ACTIONS::alignToGrid.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ReliabilityAnalysis, PCB_ACTIONS::reliabilityAnalysis.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::DesignRuleSets, PCB_ACTIONS::designRuleSets.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::LibraryDrift, PCB_ACTIONS::libraryDrift.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ToggleLiveDrc, PCB_ACTIONS::toggleLiveDrc.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::PrintedElectronics, PCB_ACTIONS::printedElectronics.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ConstraintManager, PCB_ACTIONS::constraintManager.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::Requirements, PCB_ACTIONS::requirements.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::BodyClearance, PCB_ACTIONS::bodyClearance.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ArInspect, PCB_ACTIONS::arInspect.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::TestpointManager, PCB_ACTIONS::testpointManager.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::OptimizeSwaps, PCB_ACTIONS::optimizeSwaps.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::AutoplaceFootprints, PCB_ACTIONS::autoplaceFootprints.MakeEvent() );
}
