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


void BOARD_ANALYSIS_TOOL::setTransitions()
{
    Go( &BOARD_ANALYSIS_TOOL::SignalIntegrity, PCB_ACTIONS::signalIntegrity.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::PowerIntegrity, PCB_ACTIONS::powerIntegrity.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ThermalMap, PCB_ACTIONS::thermalMap.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::EmSimulation, PCB_ACTIONS::emSimulation.MakeEvent() );
}
