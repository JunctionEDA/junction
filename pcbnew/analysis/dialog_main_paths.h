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
 * @file dialog_main_paths.h
 * View > Main Path View...: the connections between the main devices drawn over the board as bundles (the small
 * parts folded away), or the supply rails and the devices each one feeds; the normal ratsnest can be hidden while it
 * is open.  The web editor's editor/pcbdialogs/main-paths.ts; the graph is the shared core's (main_paths.cpp, kind
 * "main_paths"), which the MCP's main_paths runs too.  Modeless, re-run with Refresh after moving parts.
 */

#ifndef DIALOG_MAIN_PATHS_H
#define DIALOG_MAIN_PATHS_H

#include "dialog_board_analysis.h"
#include "main_paths.h"


class DIALOG_MAIN_PATHS : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_MAIN_PATHS( PCB_EDIT_FRAME* aFrame );
    ~DIALOG_MAIN_PATHS() override;

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    void hideRatsnest( bool aHide );

    wxChoice*   m_mode;
    wxTextCtrl* m_minPads;
    wxTextCtrl* m_maxMm;
    wxTextCtrl* m_nets;
    wxCheckBox* m_pins;
    wxCheckBox* m_hideRats;
    wxListCtrl* m_links;
    wxListCtrl* m_rails;

    ANALYSIS::MAIN_PATH_OPTIONS m_opts;
    ANALYSIS::MAIN_PATH_RESULT  m_res;
    bool                        m_ratsWasVisible = true;
    bool                        m_ratsHidden = false;
    long                        m_selLink = -1;
    long                        m_selRail = -1;
};

#endif
