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
#include "off_grid.h"

#include <board_commit.h>
#include <gal/graphics_abstraction_layer.h>
#include <pcb_draw_panel_gal.h>
#include <tools/pcb_selection_tool.h>
#include <tool/tool_manager.h>
#include <wx/msgdlg.h>

#include <pcb_edit_frame.h>
#include <tools/pcb_actions.h>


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
}
