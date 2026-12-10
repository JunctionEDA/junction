/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 2
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include <pgm_base.h>
#include <design_block.h>
#include <design_block_pane.h>
#include <design_block_library_adapter.h>
#include <panel_design_block_chooser.h>
#include <design_block_preview_widget.h>
#include <kiface_base.h>
#include <kiway_holder.h>
#include <eda_draw_frame.h>
#include <class_draw_panel_gal.h>
#include <widgets/lib_tree.h>
#include <settings/settings_manager.h>
#include <project/project_file.h>
#include <dialogs/html_message_box.h>
#include <settings/app_settings.h>
#include <string_utils.h>
#include <wildcards_and_files_ext.h>
#include <wx/log.h>
#include <wx/panel.h>
#include <wx/sizer.h>
#include <wx/splitter.h>
#include <wx/timer.h>
#include <wx/wxhtml.h>
#include <wx/msgdlg.h>
#include <widgets/wx_progress_reporters.h>
#include <collab/collab_auth.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
#include <confirm.h>
#include <eda_pattern_match.h>
#include <wx/app.h>
#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/utils.h>
#include <set>
#include <thread>


wxString PANEL_DESIGN_BLOCK_CHOOSER::g_designBlockSearchString;


PANEL_DESIGN_BLOCK_CHOOSER::PANEL_DESIGN_BLOCK_CHOOSER( EDA_DRAW_FRAME* aFrame, DESIGN_BLOCK_PANE* aParent,
                                                        std::vector<LIB_ID>&  aHistoryList,
                                                        std::function<void()> aSelectHandler,
                                                        TOOL_INTERACTIVE*     aContextMenuTool ) :

        wxPanel( aParent, wxID_ANY, wxDefaultPosition, wxDefaultSize ),
        m_dbl_click_timer( nullptr ),
        m_open_libs_timer( nullptr ),
        m_vsplitter( nullptr ),
        m_tree( nullptr ),
        m_preview( nullptr ),
        m_parent( aParent ),
        m_frame( aFrame ),
        m_selectHandler( std::move( aSelectHandler ) ),
        m_historyList( aHistoryList )
{
    DESIGN_BLOCK_LIBRARY_ADAPTER* libs = m_frame->Prj().DesignBlockLibs();

    m_adapter = DESIGN_BLOCK_TREE_MODEL_ADAPTER::Create(
            m_frame, libs, m_frame->config()->m_DesignBlockChooserPanel.tree, aContextMenuTool );

    // -------------------------------------------------------------------------------------
    // Construct the actual panel
    //

    wxBoxSizer* sizer = new wxBoxSizer( wxVERTICAL );

    m_vsplitter = new wxSplitterWindow( this, wxID_ANY, wxDefaultPosition, wxDefaultSize,
                                        wxSP_LIVE_UPDATE | wxSP_NOBORDER | wxSP_3DSASH );


    // Avoid the splitter window being assigned as the parent to additional windows.
    m_vsplitter->SetExtraStyle( wxWS_EX_TRANSIENT );

    wxPanel*    treePanel = new wxPanel( m_vsplitter );
    wxBoxSizer* treeSizer = new wxBoxSizer( wxVERTICAL );
    treePanel->SetSizer( treeSizer );

    m_detailsPanel = new wxPanel( m_vsplitter );
    m_detailsSizer = new wxBoxSizer( wxVERTICAL );
    m_detailsPanel->SetSizer( m_detailsSizer );

    m_detailsPanel->Layout();
    m_detailsSizer->Fit( m_detailsPanel );

    m_vsplitter->SetSashGravity( 0.5 );
    m_vsplitter->SetMinimumPaneSize( 20 );
    m_vsplitter->SplitHorizontally( treePanel, m_detailsPanel );

    sizer->Add( m_vsplitter, 1, wxEXPAND, 5 );

    m_tree = new LIB_TREE( treePanel, wxT( "design_blocks" ), m_adapter, LIB_TREE::FLAGS::ALL_WIDGETS, nullptr );

    treeSizer->Add( m_tree, 1, wxEXPAND, 5 );
    treePanel->Layout();
    treeSizer->Fit( treePanel );

    RefreshLibs();
    m_adapter->FinishTreeInitialization();

    m_tree->SetSearchString( g_designBlockSearchString );

    m_dbl_click_timer = new wxTimer( this );
    m_open_libs_timer = new wxTimer( this );

    SetSizer( sizer );

    Layout();

    Bind( wxEVT_TIMER, &PANEL_DESIGN_BLOCK_CHOOSER::onCloseTimer, this, m_dbl_click_timer->GetId() );
    Bind( wxEVT_TIMER, &PANEL_DESIGN_BLOCK_CHOOSER::onOpenLibsTimer, this, m_open_libs_timer->GetId() );
    Bind( EVT_LIBITEM_CHOSEN, &PANEL_DESIGN_BLOCK_CHOOSER::onDesignBlockChosen, this );
    Bind( wxEVT_CHAR_HOOK, &PANEL_DESIGN_BLOCK_CHOOSER::OnChar, this );

    // Open the user's previously opened libraries on timer expiration.
    // This is done on a timer because we need a gross hack to keep GTK from garbling the
    // display. Must be longer than the search debounce timer.
    m_open_libs_timer->StartOnce( 300 );

    buildLibrarySection();
}


PANEL_DESIGN_BLOCK_CHOOSER::~PANEL_DESIGN_BLOCK_CHOOSER()
{
    Unbind( wxEVT_TIMER, &PANEL_DESIGN_BLOCK_CHOOSER::onCloseTimer, this );
    Unbind( EVT_LIBITEM_SELECTED, &PANEL_DESIGN_BLOCK_CHOOSER::onDesignBlockSelected, this );
    Unbind( EVT_LIBITEM_CHOSEN, &PANEL_DESIGN_BLOCK_CHOOSER::onDesignBlockChosen, this );
    Unbind( wxEVT_CHAR_HOOK, &PANEL_DESIGN_BLOCK_CHOOSER::OnChar, this );

    if( m_libraryAlive )
        m_libraryAlive->store( false );

    // Stop the timer during destruction early to avoid potential race conditions (that do happen)
    m_dbl_click_timer->Stop();
    m_open_libs_timer->Stop();
    delete m_dbl_click_timer;
    delete m_open_libs_timer;
}


void PANEL_DESIGN_BLOCK_CHOOSER::SaveSettings()
{
    g_designBlockSearchString = m_tree->GetSearchString();

    if( APP_SETTINGS_BASE* cfg = m_frame->config() )
    {
        // Save any changes to column widths, etc.
        m_adapter->SaveSettings();

        cfg->m_DesignBlockChooserPanel.width = GetParent()->ToDIP( GetParent()->GetSize().x );
        cfg->m_DesignBlockChooserPanel.height = GetParent()->ToDIP( GetParent()->GetSize().y );
        cfg->m_DesignBlockChooserPanel.sash_pos_v = m_vsplitter->GetSashPosition();
        cfg->m_DesignBlockChooserPanel.sort_mode = m_tree->GetSortMode();
    }
}


void PANEL_DESIGN_BLOCK_CHOOSER::ShowChangedLanguage()
{
    if( m_tree )
        m_tree->ShowChangedLanguage();
}


void PANEL_DESIGN_BLOCK_CHOOSER::SetPreviewWidgetFactory(
        std::function<DESIGN_BLOCK_PREVIEW_WIDGET*( wxWindow* aParent )> aFactory )
{
    m_previewFactory = std::move( aFactory );

    // Only a modern canvas costs a render thread and GPU device. Others are built with the pane,
    // since creating them later reorders the startup of the editor's own canvas.
    if( m_frame->GetCanvas() && m_frame->GetCanvas()->GetBackend() == EDA_DRAW_PANEL_GAL::GAL_TYPE_MODERN )
    {
        m_detailsPanel->Bind( wxEVT_PAINT, &PANEL_DESIGN_BLOCK_CHOOSER::onDetailsPaint, this );
        return;
    }

    m_preview = m_previewFactory( m_detailsPanel );
    m_detailsSizer->Add( m_preview, 1, wxEXPAND, 5 );
    Layout();
}


void PANEL_DESIGN_BLOCK_CHOOSER::onDetailsPaint( wxPaintEvent& aEvent )
{
    m_detailsPanel->Unbind( wxEVT_PAINT, &PANEL_DESIGN_BLOCK_CHOOSER::onDetailsPaint, this );

    // Creating a child window from inside a paint handler is not safe on every platform
    CallAfter( &PANEL_DESIGN_BLOCK_CHOOSER::createPreview );
    aEvent.Skip();
}


void PANEL_DESIGN_BLOCK_CHOOSER::createPreview()
{
    if( m_preview || !m_previewFactory )
        return;

    m_preview = m_previewFactory( m_detailsPanel );
    m_detailsSizer->Add( m_preview, 1, wxEXPAND, 5 );
    m_detailsPanel->Layout();

    // A block may have been selected while the pane was hidden
    displaySelectedDesignBlock();
}


void PANEL_DESIGN_BLOCK_CHOOSER::OnChar( wxKeyEvent& aEvent )
{
    if( aEvent.GetKeyCode() == WXK_ESCAPE )
    {
        wxObject* eventSource = aEvent.GetEventObject();

        if( wxTextCtrl* textCtrl = dynamic_cast<wxTextCtrl*>( eventSource ) )
        {
            // First escape cancels search string value
            if( textCtrl->GetValue() == m_tree->GetSearchString() && !m_tree->GetSearchString().IsEmpty() )
            {
                m_tree->SetSearchString( wxEmptyString );
                return;
            }
        }
    }
    else
    {
        aEvent.Skip();
    }
}


void PANEL_DESIGN_BLOCK_CHOOSER::FinishSetup()
{
    if( APP_SETTINGS_BASE* cfg = m_frame->config() )
    {
        auto horizPixelsFromDU =
                [&]( int x ) -> int
                {
                    wxSize sz( x, 0 );
                    return GetParent()->ConvertDialogToPixels( sz ).x;
                };

        auto vertPixelsFromDU =
                [&]( int y ) -> int
                {
                    wxSize sz( 0, y );
                    return GetParent()->ConvertDialogToPixels( sz ).y;
                };

        APP_SETTINGS_BASE::PANEL_DESIGN_BLOCK_CHOOSER& panelCfg = cfg->m_DesignBlockChooserPanel;

        int w = panelCfg.width > 40 ? GetParent()->FromDIP( panelCfg.width ) : horizPixelsFromDU( 440 );
        int h = panelCfg.height > 40 ? GetParent()->FromDIP( panelCfg.height ) : vertPixelsFromDU( 340 );

        GetParent()->SetSize( wxSize( w, h ) );
        GetParent()->Layout();

        // We specify the width of the right window (m_design_block_view_panel), because specify
        // the width of the left window does not work as expected when SetSashGravity() is called

        if( panelCfg.sash_pos_h < 0 )
            panelCfg.sash_pos_h = horizPixelsFromDU( 220 );

        if( panelCfg.sash_pos_v < 0 )
            panelCfg.sash_pos_v = vertPixelsFromDU( 230 );

        if( m_vsplitter )
            m_vsplitter->SetSashPosition( panelCfg.sash_pos_v );

        m_adapter->SetSortMode( (LIB_TREE_MODEL_ADAPTER::SORT_MODE) panelCfg.sort_mode );
    }
}


void PANEL_DESIGN_BLOCK_CHOOSER::RefreshLibs( bool aProgress )
{
    // Unselect before syncing to avoid null reference in the adapter
    // if a selected item is removed during the sync
    LIB_ID savedSelection = GetSelectedLibId();
    m_tree->Unselect();

    DESIGN_BLOCK_TREE_MODEL_ADAPTER* adapter = static_cast<DESIGN_BLOCK_TREE_MODEL_ADAPTER*>( m_adapter.get() );

    {
        // ClearLibraries frees nodes the tree control still holds rows for, and the repopulate
        // reads from disk, so the view stays detached across both
        LIB_TREE_MODEL_ADAPTER::ResetTreeView resetGuard( *adapter );

        adapter->ClearLibraries();

        rebuildHistoryNode();

        if( !m_historyList.empty() )
            adapter->SetPreselectNode( m_historyList[0], 0 );

        adapter->AddLibraries( m_frame );

        // Junction: the Library, as a group of its own below the project's and KiCad's libraries
        m_libraryGroup = &adapter->AddSourceGroup( _( "Junction Library" ), wxEmptyString );
    }

    m_tree->Regenerate( true );

    if( m_libraryAlive )
        setLibraryRows( m_libraryDesc, m_libraryBusy );

    if( savedSelection.IsValid() )
        SelectLibId( savedSelection );

    Refresh();
}


void PANEL_DESIGN_BLOCK_CHOOSER::SetPreselect( const LIB_ID& aPreselect )
{
    m_preselect = aPreselect;
    m_adapter->SetPreselectNode( aPreselect, 0 );

    if( m_tree && aPreselect.IsValid() )
        m_tree->SelectLibId( aPreselect );
}


LIB_ID PANEL_DESIGN_BLOCK_CHOOSER::GetSelectedLibId( int* aUnit ) const
{
    return m_tree->GetSelectedLibId( aUnit );
}


void PANEL_DESIGN_BLOCK_CHOOSER::SelectLibId( const LIB_ID& aLibId )
{
    m_tree->CenterLibId( aLibId );
    m_tree->SelectLibId( aLibId );
}


void PANEL_DESIGN_BLOCK_CHOOSER::onCloseTimer( wxTimerEvent& aEvent )
{
    // Hack because of eaten MouseUp event. See PANEL_DESIGN_BLOCK_CHOOSER::onDesignBlockChosen
    // for the beginning of this spaghetti noodle.

    wxMouseState state = wxGetMouseState();

    if( state.LeftIsDown() )
    {
        // Mouse hasn't been raised yet, so fire the timer again. Otherwise the
        // purpose of this timer is defeated.
        m_dbl_click_timer->StartOnce( PANEL_DESIGN_BLOCK_CHOOSER::DBLCLICK_DELAY );
    }
    else
    {
        m_frame->GetCanvas()->SetFocus();
        m_selectHandler();
        addDesignBlockToHistory( m_tree->GetSelectedLibId() );
    }
}


void PANEL_DESIGN_BLOCK_CHOOSER::onOpenLibsTimer( wxTimerEvent& aEvent )
{
    if( APP_SETTINGS_BASE* cfg = m_frame->config() )
        m_adapter->OpenLibs( cfg->m_DesignBlockChooserPanel.tree.open_libs );

    // Bind this now se we don't spam the event queue with EVT_LIBITEM_SELECTED events during
    // the initial load.
    Bind( EVT_LIBITEM_SELECTED, &PANEL_DESIGN_BLOCK_CHOOSER::onDesignBlockSelected, this );

    if( m_preselect.IsValid() )
        SelectLibId( m_preselect );
}


void PANEL_DESIGN_BLOCK_CHOOSER::onDesignBlockSelected( wxCommandEvent& aEvent )
{
    displaySelectedDesignBlock();
}


void PANEL_DESIGN_BLOCK_CHOOSER::displaySelectedDesignBlock()
{
    if( !m_preview || !m_preview->IsInitialized() )
        return;

    if( const nlohmann::json* item = libraryItem( GetSelectedLibId() ) )
    {
        previewLibraryBlock( *item );
        return;
    }

    if( GetSelectedLibId().IsValid() )
    {
        std::unique_ptr<DESIGN_BLOCK> designBlock( m_parent->GetDesignBlock( GetSelectedLibId(), true, false ) );
        m_preview->DisplayDesignBlock( designBlock.get() );
    }
}


void PANEL_DESIGN_BLOCK_CHOOSER::onDesignBlockChosen( wxCommandEvent& aEvent )
{
    // Junction: a Library block is kept in the project first, then placed like any other
    if( const nlohmann::json* item = libraryItem( m_tree->GetSelectedLibId() ) )
    {
        LIB_ID added;

        if( !installLibraryBlock( *item, added ) )
            return;

        SelectLibId( added );
    }

    if( m_tree->GetSelectedLibId().IsValid() )
    {
        // Got a selection. We can't just end the modal dialog here, because wx leaks some events
        // back to the parent window (in particular, the MouseUp following a double click).
        //
        // NOW, here's where it gets really fun. wxTreeListCtrl eats MouseUp.  This isn't really
        // feasible to bypass without a fully custom wxDataViewCtrl implementation, and even then
        // might not be fully possible (docs are vague). To get around this, we use a one-shot
        // timer to schedule the dialog close.
        //
        // See PANEL_DESIGN_BLOCK_CHOOSER::onCloseTimer for the other end of this spaghetti noodle.
        m_dbl_click_timer->StartOnce( PANEL_DESIGN_BLOCK_CHOOSER::DBLCLICK_DELAY );
    }
}

void PANEL_DESIGN_BLOCK_CHOOSER::addDesignBlockToHistory( const LIB_ID& aLibId )
{
    LIB_ID savedId = GetSelectedLibId();

    m_tree->Unselect();

    // Remove duplicates
    for( int i = (int) m_historyList.size() - 1; i >= 0; --i )
    {
        if( m_historyList[i] == aLibId )
            m_historyList.erase( m_historyList.begin() + i );
    }

    // Add the new name at the beginning of the history list
    m_historyList.insert( m_historyList.begin(), aLibId );

    // Remove extra names
    while( m_historyList.size() >= 8 )
        m_historyList.pop_back();

    // Detaching the view collapses it, and Regenerate() can only save state it can still read,
    // so carry the open libraries across by nickname
    std::vector<wxString> openLibs = m_adapter->GetOpenLibs();

    {
        // rebuildHistoryNode frees the recently-used nodes the tree control still holds rows for
        LIB_TREE_MODEL_ADAPTER::ResetTreeView resetGuard( *m_adapter );

        rebuildHistoryNode();
    }

    m_tree->Regenerate( true );
    m_adapter->OpenLibs( openLibs );

    SelectLibId( savedId );
}


void PANEL_DESIGN_BLOCK_CHOOSER::rebuildHistoryNode()
{
    m_adapter->RemoveGroup( true, false );

    // Build the history list
    std::vector<LIB_TREE_ITEM*> historyInfos;

    DESIGN_BLOCK_LIBRARY_ADAPTER* adapter = m_frame->Prj().DesignBlockLibs();

    for( const LIB_ID& lib : m_historyList )
    {
        LIB_TREE_ITEM* info = adapter->LoadDesignBlock( lib.GetLibNickname(), lib.GetLibItemName() );

        // this can be null, for example, if the design block has been deleted from a library.
        if( info != nullptr )
            historyInfos.push_back( info );
    }

    m_adapter->DoAddLibrary( wxT( "-- " ) + _( "Recently Used" ) + wxT( " --" ), wxEmptyString,
                             historyInfos, false, true )
            .m_IsRecentlyUsedGroup = true;
}


void PANEL_DESIGN_BLOCK_CHOOSER::displayErrors( wxTopLevelWindow* aWindow )
{
    // @todo: go to a more HTML !<table>! ? centric output, possibly with recommendations
    // for remedy of errors.  Add numeric error codes to PARSE_ERROR, and switch on them for
    // remedies, etc.  Full access is provided to everything in every exception!

    HTML_MESSAGE_BOX dlg( aWindow, _( "Load Error" ) );

    dlg.MessageSet( _( "Errors were encountered loading design blocks:" ) );

    wxString msg;
    // TODO(JE) library tables - this function isn't even called, but would need fixup if so
#if 0
    while( std::unique_ptr<IO_ERROR> error = DESIGN_BLOCK_LIB_TABLE::GetGlobalList().PopError() )
    {
        wxString tmp = EscapeHTML( error->Problem() );

        // Preserve new lines in error messages so queued errors don't run together.
        tmp.Replace( wxS( "\n" ), wxS( "<BR>" ) );
        msg += wxT( "<p>" ) + tmp + wxT( "</p>" );
    }
#endif
    dlg.AddHTML_Text( msg );

    dlg.ShowModal();
}


// ---------------------------------------------------------------------------------- Junction: the Library

namespace
{
/// A Library block as a row of the "Junction Library" group
class LIBRARY_TREE_ITEM : public LIB_TREE_ITEM
{
public:
    LIBRARY_TREE_ITEM( const wxString& aNickname, const wxString& aName, const wxString& aDesc,
                       std::vector<SEARCH_TERM> aTerms ) :
            m_nickname( aNickname ),
            m_name( aName ),
            m_desc( aDesc ),
            m_terms( std::move( aTerms ) )
    {}

    LIB_ID GetLIB_ID() const override
    {
        LIB_ID id;
        id.SetLibNickname( m_nickname );
        id.SetLibItemName( m_name );
        return id;
    }

    wxString                  GetName() const override { return m_name; }
    wxString                  GetLibNickname() const override { return m_nickname; }
    wxString                  GetDesc() override { return m_desc; }
    std::vector<SEARCH_TERM>& GetSearchTerms() override { return m_terms; }

private:
    wxString                 m_nickname;
    wxString                 m_name;
    wxString                 m_desc;
    std::vector<SEARCH_TERM> m_terms;
};


wxString jsonText( const nlohmann::json& aObj, const char* aKey )
{
    return COLLAB_VENDOR_PARTS::Text( aObj, aKey );
}
} // namespace


void PANEL_DESIGN_BLOCK_CHOOSER::buildLibrarySection()
{
    m_libraryAlive = std::make_shared<std::atomic<bool>>( true );
    fetchLibrary();
}


void PANEL_DESIGN_BLOCK_CHOOSER::fetchLibrary()
{
    wxString server = COLLAB_SESSION::ServerUrl();
    wxString token = COLLAB_AUTH::StoredToken( server );

    if( token.IsEmpty() )
    {
        m_libraryItems = nlohmann::json::array();
        setLibraryRows( _( "Sign in to Junction to use your Library and the Community's blocks" ) );
        return;
    }

    setLibraryRows( wxEmptyString, true );

    std::shared_ptr<std::atomic<bool>> alive = m_libraryAlive;

    std::thread(
            [this, alive, server, token]()
            {
                // The person's own blocks (and their team's) first, then the Community's with Junction's set
                nlohmann::json      all = nlohmann::json::array();
                std::set<std::string> seen;
                bool                failed = false;

                for( const wxString& scope : { wxString( wxS( "mine" ) ), wxString( wxS( "community" ) ) } )
                {
                    std::optional<nlohmann::json> got = COLLAB_REST::SearchLibrary( server, token, scope, wxEmptyString, 200 );

                    if( !got || !got->contains( "items" ) || !( *got )["items"].is_array() )
                    {
                        failed = true;
                        continue;
                    }

                    for( const nlohmann::json& it : ( *got )["items"] )
                    {
                        std::string id = it.value( "id", std::string() );

                        if( !id.empty() && seen.insert( id ).second )
                            all.push_back( it );
                    }
                }

                wxTheApp->CallAfter(
                        [this, alive, all, failed]()
                        {
                            if( !alive->load() )
                                return;

                            m_libraryItems = all;
                            setLibraryRows( all.empty() ? ( failed ? _( "The Library could not be reached" )
                                                                   : _( "Nothing in the Library yet" ) )
                                                        : wxString() );
                        } );
            } )
            .detach();
}


void PANEL_DESIGN_BLOCK_CHOOSER::setLibraryRows( const wxString& aDesc, bool aBusy )
{
    m_libraryDesc = aDesc;
    m_libraryBusy = aBusy;

    if( !m_libraryGroup )
        return;

    LIB_ID selected = m_tree->GetSelectedLibId();
    DESIGN_BLOCK_TREE_MODEL_ADAPTER* adapter = static_cast<DESIGN_BLOCK_TREE_MODEL_ADAPTER*>( m_adapter.get() );

    COLLAB_VENDOR_PARTS::TREE_ROWS& out = m_libraryRows;
    out.rows.clear();
    out.origins.clear();
    out.rowOf.clear();
    std::vector<std::unique_ptr<LIB_TREE_ITEM>> old = std::move( out.items );
    out.items.clear();

    for( int row = 0; row < (int) m_libraryItems.size(); ++row )
    {
        const nlohmann::json& it = m_libraryItems[row];
        wxString              id = jsonText( it, "id" );
        wxString              name = wxString( LIB_ID::FixIllegalLibItemChars( jsonText( it, "name" ) ).wx_str() );

        if( id.IsEmpty() || name.IsEmpty() )
            continue;

        wxString nickname = LIB_TREE_MODEL_ADAPTER::SourceLibPrefix()
                            + wxString( LIB_ID::FixIllegalLibNicknameChars( wxS( "library/" ) + id ).wx_str() );

        if( out.rowOf.count( nickname ) )
            continue;

        out.rowOf[nickname] = row;

        bool     official = it.value( "official", false );
        bool     mine = it.value( "mine", false );
        wxString owner = official ? wxString( wxS( "Junction" ) ) : jsonText( it, "owner" );
        wxString desc = jsonText( it, "description" );
        wxString category = jsonText( it, "category" );

        std::vector<SEARCH_TERM> terms;
        terms.emplace_back( name, 8, true );

        if( !category.IsEmpty() )
            terms.emplace_back( category, 4 );

        if( !owner.IsEmpty() )
            terms.emplace_back( owner, 2 );

        if( !desc.IsEmpty() )
            terms.emplace_back( desc, 1 );

        out.items.push_back( std::make_unique<LIBRARY_TREE_ITEM>( nickname, name, desc, std::move( terms ) ) );
        out.rows.push_back( out.items.back().get() );
        out.origins.push_back( mine ? wxString( _( "Mine" ) ) : owner );

        // The details: what it is, who shared it, how many parts, whether it keeps a board layout
        wxString html = wxS( "<b>" ) + EscapeHTML( name ) + wxS( "</b>" );

        if( !desc.IsEmpty() )
            html << wxS( "<br>" ) << EscapeHTML( desc );

        html << wxS( "<hr><table border=0>" );
        html << wxS( "<tr><td><b>" ) << _( "Shared by" ) << wxS( "</b></td><td>" ) << EscapeHTML( owner ) << wxS( "</td></tr>" );

        if( int parts = it.value( "parts", 0 ); parts > 0 )
            html << wxS( "<tr><td><b>" ) << _( "Parts" ) << wxS( "</b></td><td>" ) << parts << wxS( "</td></tr>" );

        html << wxS( "<tr><td><b>" ) << _( "Board layout" ) << wxS( "</b></td><td>" )
             << ( it.value( "has_pcb", false ) ? _( "Yes, placed and routed" ) : _( "No" ) ) << wxS( "</td></tr>" );

        if( !jsonText( it, "license" ).IsEmpty() )
            html << wxS( "<tr><td><b>" ) << _( "License" ) << wxS( "</b></td><td>" ) << EscapeHTML( jsonText( it, "license" ) ) << wxS( "</td></tr>" );

        html << wxS( "</table><p>" ) << _( "Double-click to add it to this project and place it." ) << wxS( "</p>" );
        adapter->SetSourceInfo( nickname, html );
    }

    m_adapter->SetSourceGroupItems( *m_libraryGroup, aDesc, out.rows, out.origins, aBusy );
    m_tree->Regenerate( true );

    if( selected.IsValid() )
        m_tree->SelectLibId( selected );
}


const nlohmann::json* PANEL_DESIGN_BLOCK_CHOOSER::libraryItem( const LIB_ID& aLibId ) const
{
    int row = m_libraryRows.RowOf( aLibId );

    if( row < 0 || !m_libraryItems.is_array() || row >= (int) m_libraryItems.size() )
        return nullptr;

    return &m_libraryItems[row];
}


void PANEL_DESIGN_BLOCK_CHOOSER::previewLibraryBlock( const nlohmann::json& aItem )
{
    wxString id = jsonText( aItem, "id" );

    // The block's files, written where the preview reads them
    auto show = [this]( const nlohmann::json& aFull )
    {
        if( !m_preview || !m_preview->IsInitialized() )
            return;

        wxFileName dir = wxFileName::DirName( wxFileName::GetTempDir() );
        dir.AppendDir( wxS( "junction-library" ) );
        dir.Mkdir( wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

        DESIGN_BLOCK blk;
        blk.SetLibId( LIB_ID( wxS( "Library" ), jsonText( aFull, "name" ) ) );
        blk.SetLibDescription( jsonText( aFull, "description" ) );

        auto write = [&]( const char* aKey, const wxString& aExt ) -> wxString
        {
            wxString text = jsonText( aFull, aKey );

            if( text.IsEmpty() )
                return wxEmptyString;

            wxFileName fn( dir.GetPath(), jsonText( aFull, "id" ), aExt );
            wxFFile    f( fn.GetFullPath(), wxS( "wb" ) );

            return f.IsOpened() && f.Write( text, wxConvUTF8 ) ? fn.GetFullPath() : wxString();
        };

        blk.SetSchematicFile( write( "sch", FILEEXT::KiCadSchematicFileExtension ) );
        blk.SetBoardFile( write( "pcb", FILEEXT::KiCadPcbFileExtension ) );
        m_preview->DisplayDesignBlock( &blk );
    };

    if( auto it = m_libraryFull.find( id ); it != m_libraryFull.end() )
    {
        show( it->second );
        return;
    }

    wxString                           server = COLLAB_SESSION::ServerUrl();
    wxString                           token = COLLAB_AUTH::StoredToken( server );
    std::shared_ptr<std::atomic<bool>> alive = m_libraryAlive;

    std::thread(
            [this, alive, server, token, id, show]()
            {
                std::optional<nlohmann::json> full = COLLAB_REST::GetLibraryBlock( server, token, id );

                wxTheApp->CallAfter(
                        [this, alive, full, id, show]()
                        {
                            if( !alive->load() || !full )
                                return;

                            m_libraryFull[id] = *full;

                            // Still the row being looked at
                            if( const nlohmann::json* item = libraryItem( GetSelectedLibId() ) )
                            {
                                if( jsonText( *item, "id" ) == id )
                                    show( *full );
                            }
                        } );
            } )
            .detach();
}


bool PANEL_DESIGN_BLOCK_CHOOSER::installLibraryBlock( const nlohmann::json& aItem, LIB_ID& aOut )
{
    wxString id = jsonText( aItem, "id" );
    wxString server = COLLAB_SESSION::ServerUrl();
    wxString token = COLLAB_AUTH::StoredToken( server );

    nlohmann::json full;

    if( auto it = m_libraryFull.find( id ); it != m_libraryFull.end() )
    {
        full = it->second;
    }
    else
    {
        wxBusyCursor                  busy;
        COLLAB_REST::ERROR_INFO       error;
        std::optional<nlohmann::json> got = COLLAB_REST::GetLibraryBlock( server, token, id, &error );

        if( !got )
        {
            DisplayErrorMessage( m_frame, _( "The block could not be fetched from the Library." ),
                                 COLLAB_REST::DescribeError( error ) );
            return false;
        }

        full = *got;
        m_libraryFull[id] = full;
    }

    if( !m_parent->AddLibraryBlock( full, aOut ) )
        return false;

    // Counted as used, as the web's Use in Project does
    std::thread( [server, token, id]() { COLLAB_REST::UseLibraryBlock( server, token, id ); } ).detach();
    return true;
}

