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

/**
 * @file dialog_route_planner.h
 * Route > Route Planner...: the open connections as a person routing by hand needs to see them before the first
 * track: the order to route in (critical nets and pairs first, then the fewest ways through), each connection's
 * corridor from the router's coarse plan, the connections that cannot be made even alone and what stands in their
 * way, the congested places, and a probe line that lists what blocks it.  The web editor's
 * editor/pcbdialogs/route-planner.ts; the planner is the shared core's (autoroute/ar_router_planner.cpp, kind
 * "route_plan"), which the MCP's plan_routes runs too.  Modeless; nothing is laid.
 */

#ifndef DIALOG_ROUTE_PLANNER_H
#define DIALOG_ROUTE_PLANNER_H

#include <nlohmann/json.hpp>

#include "dialog_board_analysis.h"

class wxStaticText;


class DIALOG_ROUTE_PLANNER : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_ROUTE_PLANNER( PCB_EDIT_FRAME* aFrame );

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    nlohmann::json request();
    void           picked( wxListCtrl* aList, long aRow );

    wxChoice*   m_scope;
    wxTextCtrl* m_nets;
    wxTextCtrl* m_time;
    wxTextCtrl* m_probeFrom;
    wxTextCtrl* m_probeTo;
    wxChoice*   m_probeLayer;
    wxCheckBox* m_corridors;
    wxListCtrl* m_order;
    wxListCtrl* m_blocked;
    wxListCtrl* m_hot;

    std::string    m_scopeRef;
    nlohmann::json m_req;
    nlohmann::json m_res;
    nlohmann::json m_pending;
    wxListCtrl*    m_selList = nullptr;
    long           m_selRow = -1;
};

#endif
