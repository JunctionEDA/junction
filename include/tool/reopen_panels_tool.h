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

#include <tool/action_menu.h>
#include <tool/tool_action.h>
#include <tool/tool_interactive.h>

#include <wx/aui/framemanager.h>
#include <wx/string.h>
#include <wx/timer.h>

#include <memory>
#include <vector>

class EDA_BASE_FRAME;


/**
 * Bring back a panel that was closed.
 *
 * An editor registers the panels a person can close (Properties, Search, Net Inspector, History,
 * ...).  The tool notices each one going away, from its close button or its View > Panels entry,
 * and offers them again in View > Closed Panels, last closed first, and through the
 * "Reopen Last Closed Panel" action (Alt+Shift+T by default), as a browser reopens a closed tab.
 */
class REOPEN_PANELS_TOOL : public TOOL_INTERACTIVE
{
public:
    REOPEN_PANELS_TOOL();
    ~REOPEN_PANELS_TOOL() override;

    bool Init() override;
    void Reset( RESET_REASON aReason ) override {}

    /**
     * A panel the person can close and reopen.
     *
     * @param aPaneName the wxAuiManager pane name.
     * @param aToggle the action that shows/hides it, so reopening also keeps the editor's own
     *                record of it (settings, check marks); nullptr shows the pane as it is.
     */
    void AddPanel( const wxString& aPaneName, const TOOL_ACTION* aToggle = nullptr );

    /// The registered panels that are hidden now: the most recently closed first.
    std::vector<wxString> ClosedPanels();

    /// The caption a panel is listed under ("Properties").
    wxString Caption( const wxString& aPaneName );

    /// Show a closed panel again; false when it is not a closed panel of this editor.
    bool Reopen( const wxString& aPaneName );

    /// The "Closed Panels" submenu for the View menu, rebuilt each time it opens.
    ACTION_MENU* MakeMenu( TOOL_INTERACTIVE* aMenuTool );

    int ReopenLast( const TOOL_EVENT& aEvent );

    static TOOL_ACTION reopenLastPanel;

private:
    void setTransitions() override;

    /// Notes which panels were shown and which went away since the last look.
    void track();

    void onPaneClose( wxAuiManagerEvent& aEvent );
    void onTimer( wxTimerEvent& aEvent );

    struct PANEL
    {
        wxString           name;
        const TOOL_ACTION* toggle = nullptr;
        bool               shown = false;
        bool               seen = false;     ///< its state has been looked at once
    };

    EDA_BASE_FRAME*       m_frame = nullptr;
    std::vector<PANEL>    m_panels;
    std::vector<wxString> m_closed;          ///< closed panels, the last closed at the back
    wxTimer               m_timer;
};
