/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 3
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * @file route_plans_tool.h
 * Junction's route planners in the Route menu (the web editor's Route > Fanout BGA..., and the ones that follow):
 * each plans in the shared C++ core (bga_fanout.cpp) and commits what it planned as one undoable step.
 */

#pragma once

#include <nlohmann/json_fwd.hpp>
#include <tools/pcb_tool_base.h>
#include <utility>
#include <vector>

class ROUTE_PLANS_TOOL : public PCB_TOOL_BASE
{
public:
    ROUTE_PLANS_TOOL() : PCB_TOOL_BASE( "pcbnew.RoutePlans" ) {}

    void Reset( RESET_REASON aReason ) override {}

    int Autoroute( const TOOL_EVENT& aEvent );
    int FanoutBga( const TOOL_EVENT& aEvent );
    int RetraceSelected( const TOOL_EVENT& aEvent );
    int AssignNetTool( const TOOL_EVENT& aEvent );
    int TuneMatchGroup( const TOOL_EVENT& aEvent );
    int SketchRoute( const TOOL_EVENT& aEvent );
    int RouteBus( const TOOL_EVENT& aEvent );
    int SketchPlace( const TOOL_EVENT& aEvent );
    int ActiveRoute( const TOOL_EVENT& aEvent );
    int ActiveRouteGuide( const TOOL_EVENT& aEvent );
    int ActiveRouteSettings( const TOOL_EVENT& aEvent );
    int RouteMultiple( const TOOL_EVENT& aEvent );

private:
    void setTransitions() override;

    /// Let the person draw a rough line (drag it, or click its corners); false when cancelled.  Points in mm.
    bool sketch( const TOOL_EVENT& aEvent, const wxString& aPrompt, double aBand, bool aCanClose,
                 std::vector<std::pair<double, double>>& aPts, bool& aClosed );
    int  sketchRoute( const TOOL_EVENT& aEvent, bool aBus );
    /// Let the person pick among the open connections (click them, or drag a line across them); false when cancelled.
    bool pickConnections( const TOOL_EVENT& aEvent, const nlohmann::json& aAll, nlohmann::json& aPicked );
    int  activeRoute( const TOOL_EVENT& aEvent, bool aGuide );
};
