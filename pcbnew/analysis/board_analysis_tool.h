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

#include <tools/pcb_tool_base.h>

/**
 * Opens the board analyses (Inspect > Power Integrity..., Inspect > Thermal Map...).  Each dialog is modeless and
 * there is one of each per frame: asking again brings the open one forward.
 */
class BOARD_ANALYSIS_TOOL : public PCB_TOOL_BASE
{
public:
    BOARD_ANALYSIS_TOOL() : PCB_TOOL_BASE( "pcbnew.BoardAnalysis" ) {}

    void Reset( RESET_REASON aReason ) override {}

    int SignalIntegrity( const TOOL_EVENT& aEvent );
    int PowerIntegrity( const TOOL_EVENT& aEvent );
    int ThermalMap( const TOOL_EVENT& aEvent );
    int EmSimulation( const TOOL_EVENT& aEvent );
    int ManufacturingChecks( const TOOL_EVENT& aEvent );
    int ClearanceMatrix( const TOOL_EVENT& aEvent );
    int OffGridItems( const TOOL_EVENT& aEvent );
    int AlignToGrid( const TOOL_EVENT& aEvent );
    int ReliabilityAnalysis( const TOOL_EVENT& aEvent );

private:
    void setTransitions() override;
};
