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

#include <tool/reopen_panels_tool.h>

#include <eda_base_frame.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>

#include <wx/aui/framemanager.h>
#include <wx/intl.h>
#include <wx/menu.h>

#include <algorithm>


TOOL_ACTION REOPEN_PANELS_TOOL::reopenLastPanel( TOOL_ACTION_ARGS()
        .Name( "common.Control.reopenLastPanel" )
        .Scope( AS_GLOBAL )
        .DefaultHotkey( MD_ALT + MD_SHIFT + 'T' )
        .FriendlyName( "Reopen Last Closed Panel" )
        .Tooltip( "Show the panel that was closed last again" ) );


namespace
{

/// Menu ids of the closed panels' entries (one block for every editor)
int closedPanelId( int aIndex )
{
    static const int first = wxIdManager::ReserveId( 64 );
    return first + aIndex;
}


/**
 * View > Closed Panels: the editor's closed panels, last closed first, rebuilt as it opens.
 */
class CLOSED_PANELS_MENU : public ACTION_MENU
{
public:
    CLOSED_PANELS_MENU( REOPEN_PANELS_TOOL* aPanels, TOOL_INTERACTIVE* aMenuTool ) :
            ACTION_MENU( false, aMenuTool ),
            m_panels( aPanels ),
            m_menuTool( aMenuTool )
    {
        SetTitle( _( "Closed Panels" ) );
        update();
    }

protected:
    ACTION_MENU* create() const override { return new CLOSED_PANELS_MENU( m_panels, m_menuTool ); }

    void update() override
    {
        Clear();
        m_names = m_panels->ClosedPanels();

        if( m_names.empty() )
        {
            wxMenuItem* none = Append( closedPanelId( 63 ), _( "No closed panels" ) );
            none->Enable( false );
            return;
        }

        for( size_t i = 0; i < m_names.size() && i < 63; ++i )
        {
            Append( closedPanelId( (int) i ), m_panels->Caption( m_names[i] ),
                    wxString::Format( _( "Show the %s panel again" ), m_panels->Caption( m_names[i] ) ) );
        }
    }

    OPT_TOOL_EVENT eventHandler( const wxMenuEvent& aEvent ) override
    {
        int index = aEvent.GetId() - closedPanelId( 0 );

        if( index >= 0 && index < (int) m_names.size() )
        {
            // Reopened after the menu has closed: a panel toggle may open dialogs of its own
            wxString name = m_names[index];
            REOPEN_PANELS_TOOL* panels = m_panels;

            CallAfter( [panels, name]() { panels->Reopen( name ); } );
        }

        return OPT_TOOL_EVENT();
    }

private:
    REOPEN_PANELS_TOOL*   m_panels;
    TOOL_INTERACTIVE*     m_menuTool;
    std::vector<wxString> m_names;
};

} // namespace


REOPEN_PANELS_TOOL::REOPEN_PANELS_TOOL() :
        TOOL_INTERACTIVE( "common.ReopenPanels" )
{
}


REOPEN_PANELS_TOOL::~REOPEN_PANELS_TOOL()
{
    m_timer.Stop();

    if( m_frame )
    {
        m_frame->Unbind( wxEVT_AUI_PANE_CLOSE, &REOPEN_PANELS_TOOL::onPaneClose, this );
        m_timer.Unbind( wxEVT_TIMER, &REOPEN_PANELS_TOOL::onTimer, this );
    }
}


bool REOPEN_PANELS_TOOL::Init()
{
    m_frame = dynamic_cast<EDA_BASE_FRAME*>( m_toolMgr->GetToolHolder() );

    if( !m_frame )
        return true;

    // Every handler of the frame's close event still runs (Skip): only noted here
    m_frame->Bind( wxEVT_AUI_PANE_CLOSE, &REOPEN_PANELS_TOOL::onPaneClose, this );

    // A panel hidden from its View > Panels entry sends no close event: looked at once a second
    m_timer.Bind( wxEVT_TIMER, &REOPEN_PANELS_TOOL::onTimer, this );
    m_timer.Start( 1000 );
    return true;
}


void REOPEN_PANELS_TOOL::AddPanel( const wxString& aPaneName, const TOOL_ACTION* aToggle )
{
    for( PANEL& panel : m_panels )
    {
        if( panel.name == aPaneName )
        {
            panel.toggle = aToggle;
            return;
        }
    }

    PANEL panel;
    panel.name = aPaneName;
    panel.toggle = aToggle;
    m_panels.push_back( panel );
}


void REOPEN_PANELS_TOOL::track()
{
    if( !m_frame )
        return;

    wxAuiManager& mgr = m_frame->GetAuiManager();

    for( PANEL& panel : m_panels )
    {
        wxAuiPaneInfo& pane = mgr.GetPane( panel.name );

        if( !pane.IsOk() )
            continue;

        bool shown = pane.IsShown();

        if( panel.seen && panel.shown && !shown )
        {
            // Just closed: to the back of the list (the front of the menu)
            std::erase( m_closed, panel.name );
            m_closed.push_back( panel.name );
        }
        else if( shown )
        {
            std::erase( m_closed, panel.name );
        }

        panel.shown = shown;
        panel.seen = true;
    }
}


void REOPEN_PANELS_TOOL::onPaneClose( wxAuiManagerEvent& aEvent )
{
    aEvent.Skip();

    wxAuiPaneInfo* pane = aEvent.GetPane();

    if( !pane )
        return;

    for( PANEL& panel : m_panels )
    {
        if( panel.name == pane->name )
        {
            std::erase( m_closed, panel.name );
            m_closed.push_back( panel.name );
            panel.shown = false;
            panel.seen = true;
        }
    }
}


void REOPEN_PANELS_TOOL::onTimer( wxTimerEvent& aEvent )
{
    track();
}


std::vector<wxString> REOPEN_PANELS_TOOL::ClosedPanels()
{
    track();

    std::vector<wxString> out;

    if( !m_frame )
        return out;

    wxAuiManager& mgr = m_frame->GetAuiManager();

    auto hidden = [&]( const wxString& aName )
    {
        wxAuiPaneInfo& pane = mgr.GetPane( aName );
        return pane.IsOk() && !pane.IsShown();
    };

    // The ones seen going away, the last first
    for( auto it = m_closed.rbegin(); it != m_closed.rend(); ++it )
    {
        if( hidden( *it ) )
            out.push_back( *it );
    }

    // Then those that were already hidden when the editor opened
    for( const PANEL& panel : m_panels )
    {
        if( hidden( panel.name ) && std::find( out.begin(), out.end(), panel.name ) == out.end() )
            out.push_back( panel.name );
    }

    return out;
}


wxString REOPEN_PANELS_TOOL::Caption( const wxString& aPaneName )
{
    if( m_frame )
    {
        wxAuiPaneInfo& pane = m_frame->GetAuiManager().GetPane( aPaneName );

        if( pane.IsOk() && !pane.caption.IsEmpty() )
            return pane.caption;
    }

    return aPaneName;
}


bool REOPEN_PANELS_TOOL::Reopen( const wxString& aPaneName )
{
    if( !m_frame )
        return false;

    auto it = std::find_if( m_panels.begin(), m_panels.end(),
                            [&]( const PANEL& aPanel ) { return aPanel.name == aPaneName; } );

    if( it == m_panels.end() )
        return false;

    wxAuiManager&  mgr = m_frame->GetAuiManager();
    wxAuiPaneInfo& pane = mgr.GetPane( aPaneName );

    if( !pane.IsOk() || pane.IsShown() )
        return false;

    if( it->toggle && m_toolMgr )
    {
        // The editor's own toggle keeps its settings and check marks right
        m_toolMgr->RunAction( *it->toggle );
    }

    if( !pane.IsShown() )
    {
        pane.Show();
        mgr.Update();
    }

    std::erase( m_closed, aPaneName );
    it->shown = true;
    it->seen = true;
    return true;
}


int REOPEN_PANELS_TOOL::ReopenLast( const TOOL_EVENT& aEvent )
{
    std::vector<wxString> closed = ClosedPanels();

    if( !closed.empty() )
        Reopen( closed.front() );

    return 0;
}


ACTION_MENU* REOPEN_PANELS_TOOL::MakeMenu( TOOL_INTERACTIVE* aMenuTool )
{
    return new CLOSED_PANELS_MENU( this, aMenuTool );
}


void REOPEN_PANELS_TOOL::setTransitions()
{
    Go( &REOPEN_PANELS_TOOL::ReopenLast, reopenLastPanel.MakeEvent() );
}
