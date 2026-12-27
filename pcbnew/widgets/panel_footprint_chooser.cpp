/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2014 Henner Zeller <h.zeller@acm.org>
 * Copyright (C) 2023 CERN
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

#include <widgets/panel_footprint_chooser.h>
#include <algorithm>
#include <memory>
#include <optional>
#include <wx/button.h>
#include <wx/clipbrd.h>
#include <wx/display.h>
#include <wx/log.h>
#include <wx/panel.h>
#include <wx/sizer.h>
#include <wx/splitter.h>
#include <wx/srchctrl.h>
#include <wx/timer.h>
#include <wx/utils.h>
#include <wx/wxhtml.h>
#include <pcb_base_frame.h>
#include <pcbnew_settings.h>
#include <pgm_base.h>
#include <footprint_library_adapter.h>
#include <settings/settings_manager.h>
#include <widgets/lib_tree.h>
#include <widgets/wx_progress_reporters.h>
#include <widgets/footprint_preview_widget.h>
#include <footprint.h>
#include <project_pcb.h>
#include <kiface_base.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <widgets/kistatusbar.h>
#include <collab/collab_auth.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
#include <collab/collab_vendor_parts.h>
#include <wx/menu.h>
#include <confirm.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <string_utils.h>
#include <wx/app.h>
#include <thread>

// When a new footprint is selected, a custom event is sent, for instance to update
// 3D viewer. So define a FP_SELECTION_EVENT event
wxDEFINE_EVENT( FP_SELECTION_EVENT, wxCommandEvent );

PANEL_FOOTPRINT_CHOOSER::PANEL_FOOTPRINT_CHOOSER( PCB_BASE_FRAME* aFrame, wxTopLevelWindow* aParent,
                                                  const wxArrayString& aFootprintHistoryList,
                                                  std::function<bool( LIB_TREE_NODE& )> aFilter,
                                                  std::function<void()> aAcceptHandler,
                                                  std::function<void()> aEscapeHandler ) :
        wxPanel( aParent, wxID_ANY, wxDefaultPosition, wxDefaultSize ),
        m_hsplitter( nullptr ),
        m_vsplitter( nullptr ),
        m_frame( aFrame ),
        m_filter( std::move( aFilter ) ),
        m_acceptHandler( std::move( aAcceptHandler ) ),
        m_escapeHandler( std::move( aEscapeHandler ) )
{
    m_CurrFootprint = nullptr;
    FOOTPRINT_LIBRARY_ADAPTER* footprints = PROJECT_PCB::FootprintLibAdapter( &aFrame->Prj() );

    // Ensure libraries are loaded before building the tree. This is necessary when the footprint
    // chooser is opened from contexts that don't preload libraries (e.g., from Eeschema).
    footprints->AsyncLoad();

    bool waited = true;

    {
        std::unique_ptr<WX_PROGRESS_REPORTER> progress;
        std::optional<float>                  fraction;

        while( ( fraction = footprints->AsyncLoadProgress() ) && *fraction < 1 )
        {
            // The dialog only appears when the load is still running
            if( !progress )
                progress = std::make_unique<WX_PROGRESS_REPORTER>( aFrame, _( "Loading Footprint Libraries" ), 1,
                                                                    PR_CAN_ABORT );

            progress->SetCurrentProgress( *fraction );

            // The load can be a preload the whole process shares, so Cancel only stops this wait for it
            if( !progress->KeepRefreshing() )
            {
                waited = false;
                break;
            }

            wxMilliSleep( 50 );
        }
    }

    if( waited )
        footprints->BlockUntilLoaded();

    footprints->RefreshChangedLibraries();

    m_adapter = FP_TREE_MODEL_ADAPTER::Create( aFrame, footprints );
    FP_TREE_MODEL_ADAPTER* adapter = static_cast<FP_TREE_MODEL_ADAPTER*>( m_adapter.get() );

    std::vector<LIB_TREE_ITEM*> historyInfos;

    for( const wxString& item : aFootprintHistoryList )
    {
        LIB_ID fpid;

        if( fpid.Parse( item ) >= 0 )
            continue;

        FOOTPRINT* fp = footprints->LoadFootprint( fpid, false );

        if( fp != nullptr )
        {
            historyInfos.push_back( fp );
            m_historyFootprints.push_back( std::unique_ptr<FOOTPRINT>( fp ) );
        }
    }

    adapter->DoAddLibrary( wxT( "-- " ) + _( "Recently Used" ) + wxT( " --" ), wxEmptyString,
                           historyInfos, false, true )
            .m_IsRecentlyUsedGroup = true;

    if( historyInfos.size() )
        adapter->SetPreselectNode( historyInfos[0]->GetLIB_ID(), 0 );

    adapter->SetFilter( &m_filter );
    adapter->AddLibraries( m_frame );

    // The web chooser's vendor source: one group of the tree, above the libraries
    m_vendorAlive = std::make_shared<std::atomic<bool>>( true );
    // named for the vendors kept in part search (right-click > Show in Search, shared with the web choosers)
    m_vendorGroup = &adapter->AddSourceGroup( COLLAB_VENDOR_PARTS::VendorsGroupName(), wxEmptyString );

    if( COLLAB_VENDOR_PARTS::HiddenSources().contains( "kicad" ) )
        adapter->SetHiddenOrigins( { wxS( "official" ) } );

    // -------------------------------------------------------------------------------------
    // Construct the actual panel
    //

    wxBoxSizer* sizer = new wxBoxSizer( wxVERTICAL );

    m_vsplitter = new wxSplitterWindow( this, wxID_ANY, wxDefaultPosition, wxDefaultSize,
                                        wxSP_LIVE_UPDATE | wxSP_NOBORDER | wxSP_3DSASH );

    m_hsplitter = new wxSplitterWindow( m_vsplitter, wxID_ANY, wxDefaultPosition, wxDefaultSize,
                                        wxSP_LIVE_UPDATE | wxSP_NOBORDER | wxSP_3DSASH );

    // Avoid the splitter window being assigned as the Parent to additional windows
    m_vsplitter->SetExtraStyle( wxWS_EX_TRANSIENT );
    m_hsplitter->SetExtraStyle( wxWS_EX_TRANSIENT );

    m_detailsPanel = new wxPanel( m_vsplitter );
    auto detailsSizer = new wxBoxSizer( wxVERTICAL );
    m_detailsPanel->SetSizer( detailsSizer );

    m_details = new HTML_WINDOW( m_detailsPanel, wxID_ANY, wxDefaultPosition, wxDefaultSize );
    detailsSizer->Add( m_details, 1, wxEXPAND, 5 );
    m_detailsPanel->Layout();
    detailsSizer->Fit( m_detailsPanel );

    m_vsplitter->SetSashGravity( 0.5 );

    // Ensure splitted areas are always shown (i.e. 0 size not allowed) when m_detailsPanel is shown
    m_vsplitter->SetMinimumPaneSize( 80 );  // arbitrary value but reasonable min size
    m_vsplitter->SplitHorizontally( m_hsplitter, m_detailsPanel );

    sizer->Add( m_vsplitter, 1, wxEXPAND, 5 );

    m_tree = new LIB_TREE( m_hsplitter, wxT( "footprints" ), m_adapter,
                           LIB_TREE::FLAGS::ALL_WIDGETS, m_details );

    m_hsplitter->SetSashGravity( 0.8 );
    m_hsplitter->SetMinimumPaneSize( 20 );

    m_RightPanel = new wxPanel( m_hsplitter );
    m_RightPanelSizer = new wxBoxSizer( wxVERTICAL );

    m_preview_ctrl = new FOOTPRINT_PREVIEW_WIDGET( m_RightPanel, m_frame->Kiway() );
    m_preview_ctrl->SetUserUnits( m_frame->GetUserUnits() );
    m_RightPanelSizer->Add( m_preview_ctrl, 1, wxEXPAND, 5 );

    m_RightPanel->SetSizer( m_RightPanelSizer );
    m_RightPanel->Layout();
    m_RightPanelSizer->Fit( m_RightPanel );

    m_hsplitter->SplitVertically( m_tree, m_RightPanel );

    m_dbl_click_timer = new wxTimer( this );
    m_open_libs_timer = new wxTimer( this );

    SetSizer( sizer );

    m_adapter->FinishTreeInitialization();

    Bind( wxEVT_TIMER, &PANEL_FOOTPRINT_CHOOSER::onCloseTimer, this, m_dbl_click_timer->GetId() );
    Bind( wxEVT_TIMER, &PANEL_FOOTPRINT_CHOOSER::onOpenLibsTimer, this, m_open_libs_timer->GetId() );
    Bind( EVT_LIBITEM_SELECTED, &PANEL_FOOTPRINT_CHOOSER::onFootprintSelected, this );
    Bind( EVT_LIBITEM_CHOSEN, &PANEL_FOOTPRINT_CHOOSER::onFootprintChosen, this );
    m_frame->Bind( wxEVT_MENU_OPEN, &PANEL_FOOTPRINT_CHOOSER::onMenuOpen, this );
    m_frame->Bind( wxEVT_MENU_CLOSE, &PANEL_FOOTPRINT_CHOOSER::onMenuClose, this );

    m_details->Connect( wxEVT_CHAR_HOOK,
                        wxKeyEventHandler( PANEL_FOOTPRINT_CHOOSER::OnDetailsCharHook ),
                        nullptr, this );

    m_vendorTimer = new wxTimer( this );
    Bind( wxEVT_TIMER, &PANEL_FOOTPRINT_CHOOSER::onVendorTimer, this, m_vendorTimer->GetId() );
    Bind( wxEVT_TEXT, &PANEL_FOOTPRINT_CHOOSER::onSearchText, this );

    // The search box's clear button (macOS sends no text event for it)
    Bind( wxEVT_SEARCH_CANCEL, &PANEL_FOOTPRINT_CHOOSER::onSearchText, this );

    // With the search box empty the group lists the vendor parts placed lately
    if( m_vendorGroup )
        m_vendorGroup->m_ListedWithoutSearch = true;

    // Show in Search: on the Vendors group and every library (right-click)
    {
        wxString server = COLLAB_SESSION::ServerUrl();
        wxString token = COLLAB_AUTH::StoredToken( server );
        std::shared_ptr<std::atomic<bool>> alive = m_vendorAlive;

        if( !token.IsEmpty() )
        {
            m_adapter->SetLibraryMenu(
                    []( wxMenu& aMenu )
                    {
                        COLLAB_VENDOR_PARTS::AppendShowInSearch( aMenu );
                    },
                    [this, alive, server, token]( int aId )
                    {
                        COLLAB_VENDOR_PARTS::PickShowInSearch( aId, this, server, token,
                                                               [this, alive]()
                                                               {
                                                                   if( alive->load() )
                                                                       applyShownSources();
                                                               } );
                    } );

            COLLAB_VENDOR_PARTS::FetchHiddenSources( server, token,
                                                     [this, alive]()
                                                     {
                                                         if( alive->load() )
                                                             applyShownSources();
                                                     } );
        }
    }

    // The search box may already hold the last search (else the timer lists the recent parts)
    m_vendorQuery = wxS( "\x01" );
    m_vendorTimer->StartOnce( 400 );

    Layout();

    // Open the user's previously opened libraries on timer expiration.
    // This is done on a timer because we need a gross hack to keep GTK from garbling the
    // display. Must be longer than the search debounce timer.
    m_open_libs_timer->StartOnce( 300 );
}


PANEL_FOOTPRINT_CHOOSER::~PANEL_FOOTPRINT_CHOOSER()
{
    m_frame->Unbind( wxEVT_MENU_OPEN, &PANEL_FOOTPRINT_CHOOSER::onMenuOpen, this );
    m_frame->Unbind( wxEVT_MENU_CLOSE, &PANEL_FOOTPRINT_CHOOSER::onMenuClose, this );
    Unbind( wxEVT_TIMER, &PANEL_FOOTPRINT_CHOOSER::onCloseTimer, this );
    Unbind( EVT_LIBITEM_SELECTED, &PANEL_FOOTPRINT_CHOOSER::onFootprintSelected, this );
    Unbind( EVT_LIBITEM_CHOSEN, &PANEL_FOOTPRINT_CHOOSER::onFootprintChosen, this );

    m_details->Disconnect( wxEVT_CHAR_HOOK, wxKeyEventHandler( PANEL_FOOTPRINT_CHOOSER::OnDetailsCharHook ),
                           nullptr, this );

    // Vendor searches still on their way must not reach this panel
    if( m_vendorAlive )
        m_vendorAlive->store( false );

    if( m_vendorTimer )
    {
        m_vendorTimer->Stop();
        delete m_vendorTimer;
        m_vendorTimer = nullptr;
    }

    // I am not sure the following two lines are necessary, but they will not hurt anyone
    m_dbl_click_timer->Stop();
    m_open_libs_timer->Stop();
    delete m_dbl_click_timer;
    delete m_open_libs_timer;

    if( PCBNEW_SETTINGS* cfg = GetAppSettings<PCBNEW_SETTINGS>( "pcbnew" ) )
    {
        // Save any changes to column widths, etc.
        m_adapter->SaveSettings();

        cfg->m_FootprintChooser.width = GetParent()->ToDIP( GetParent()->GetSize().x );
        cfg->m_FootprintChooser.height = GetParent()->ToDIP( GetParent()->GetSize().y );
        cfg->m_FootprintChooser.sash_h = m_hsplitter->GetSashPosition();

        if( m_vsplitter )
            cfg->m_FootprintChooser.sash_v = m_vsplitter->GetSashPosition();

        cfg->m_FootprintChooser.sort_mode = m_tree->GetSortMode();
    }
}


void PANEL_FOOTPRINT_CHOOSER::OnChar( wxKeyEvent& aEvent )
{
    if( aEvent.GetKeyCode() == WXK_ESCAPE )
    {
        // First escape clears search string, second escape closes
        if( !m_tree->GetSearchString().IsEmpty() )
        {
            m_tree->SetSearchString( wxEmptyString );
            Regenerate();
            GetFocusTarget()->SetFocus();

            // The vendor results go with the search text
            if( m_vendorTimer )
                m_vendorTimer->StartOnce( 1 );

            return;
        }

        m_escapeHandler();
    }
    else
    {
        aEvent.Skip();
    }
}


void PANEL_FOOTPRINT_CHOOSER::onMenuOpen( wxMenuEvent& aEvent )
{
    m_tree->BlockPreview( true );
    aEvent.Skip();
}


void PANEL_FOOTPRINT_CHOOSER::onMenuClose( wxMenuEvent& aEvent )
{
    m_tree->BlockPreview( false );
    aEvent.Skip();
}


void PANEL_FOOTPRINT_CHOOSER::FinishSetup()
{
    if( PCBNEW_SETTINGS* settings = GetAppSettings<PCBNEW_SETTINGS>( "pcbnew" ) )
    {
        auto horizPixelsFromDU =
                [&]( int x ) -> int
                {
                    wxSize sz( x, 0 );
                    return GetParent()->ConvertDialogToPixels( sz ).x;
                };

        PCBNEW_SETTINGS::FOOTPRINT_CHOOSER& cfg = settings->m_FootprintChooser;

        // The persisted size is stored in DIP so it is independent of the monitor it was saved
        // on. Restoring raw pixels would scale the window by the DPI ratio when reopened on a
        // different-scale display, producing a window that spills across monitors.
        int w = cfg.width > 40 ? GetParent()->FromDIP( cfg.width ) : horizPixelsFromDU( 440 );
        int h = cfg.height > 40 ? GetParent()->FromDIP( cfg.height ) : horizPixelsFromDU( 340 );

        // Cap to the work area so a stale pre-DIP setting cannot reopen the window across monitors.
        if( int display = wxDisplay::GetFromWindow( GetParent() ); display != wxNOT_FOUND )
        {
            wxRect workArea = wxDisplay( display ).GetClientArea();
            w = std::min( w, workArea.GetWidth() );
            h = std::min( h, workArea.GetHeight() );
        }

        GetParent()->SetSize( wxSize( w, h ) );
        GetParent()->Layout();

        // We specify the width of the right window (m_symbol_view_panel), because specify
        // the width of the left window does not work as expected when SetSashGravity() is called
        if( cfg.sash_h < 0 )
            cfg.sash_h = horizPixelsFromDU( 220 );

        m_hsplitter->SetSashPosition( cfg.sash_h );

        if( cfg.sash_v < 0 )
            cfg.sash_v = horizPixelsFromDU( 230 );

        if( m_vsplitter )
            m_vsplitter->SetSashPosition( cfg.sash_v );

        m_adapter->SetSortMode( (LIB_TREE_MODEL_ADAPTER::SORT_MODE) cfg.sort_mode );
    }
}


void PANEL_FOOTPRINT_CHOOSER::SetPreselect( const LIB_ID& aPreselect )
{
    m_preselect = aPreselect;
    m_adapter->SetPreselectNode( aPreselect, 0 );

    if( m_tree && aPreselect.IsValid() )
        m_tree->SelectLibId( aPreselect );
}


LIB_ID PANEL_FOOTPRINT_CHOOSER::GetSelectedLibId() const
{
    // A vendor part's footprint, kept in the project by AcceptVendorPart()
    if( m_vendorRow >= 0 )
        return m_vendorLibId;

    return m_tree->GetSelectedLibId();
}


void PANEL_FOOTPRINT_CHOOSER::onCloseTimer( wxTimerEvent& aEvent )
{
    // Hack because of eaten MouseUp event. See PANEL_FOOTPRINT_CHOOSER::onFootprintChosen
    // for the beginning of this spaghetti noodle.

    auto state = wxGetMouseState();

    if( state.LeftIsDown() )
    {
        // Mouse hasn't been raised yet, so fire the timer again. Otherwise the
        // purpose of this timer is defeated.
        m_dbl_click_timer->StartOnce( PANEL_FOOTPRINT_CHOOSER::DblClickDelay );
    }
    else
    {
        // A vendor part is kept in the project first; when it cannot be, the chooser stays open
        if( m_vendorRow >= 0 && !AcceptVendorPart() )
            return;

        m_acceptHandler();
    }
}


#include <footprint_preview_panel.h>

void PANEL_FOOTPRINT_CHOOSER::onOpenLibsTimer( wxTimerEvent& aEvent )
{
    // Freeze across both steps so the expand and the re-scroll paint as a single final
    // state, otherwise the selected row visibly shifts and snaps back.
    m_tree->Freeze();

    if( PCBNEW_SETTINGS* cfg = dynamic_cast<PCBNEW_SETTINGS*>( Kiface().KifaceSettings() ) )
        m_adapter->OpenLibs( cfg->m_LibTree.open_libs );

    // OpenLibs reshuffles the tree, so re-assert the preselected footprint.
    if( m_preselect.IsValid() )
        m_tree->SelectLibId( m_preselect );

    m_tree->Thaw();
}


void PANEL_FOOTPRINT_CHOOSER::onFootprintSelected( wxCommandEvent& aEvent )
{
    LIB_ID lib_id = m_tree->GetSelectedLibId();

    // A vendor part (a row of the Vendors group): its listing and drawings come from Junction
    if( LIB_TREE_MODEL_ADAPTER::IsSourceLibId( lib_id ) )
    {
        int row = m_vendorRows.RowOf( lib_id );

        // The "Searching Vendors..." row names no part
        if( row < 0 )
            clearVendorSelection();
        else
            selectVendorRow( row );

        return;
    }

    // A library row picked after a vendor part takes over; the tree losing its selection while
    // the vendor group is rebuilt leaves the vendor part's preview alone
    if( m_tree->GetCurrentTreeNode() )
    {
        clearVendorSelection();
    }
    else if( m_vendorRow >= 0 )
    {
        // The tree cleared the details for its empty selection: the vendor part keeps them
        selectVendorRow( m_vendorRow );
        return;
    }

    if( !m_preview_ctrl || !m_preview_ctrl->IsInitialized() )
        return;

    if( !lib_id.IsValid() )
    {
        m_preview_ctrl->SetStatusText( _( "No footprint selected" ) );
    }
    else
    {
        m_preview_ctrl->ClearStatus();
        m_preview_ctrl->DisplayFootprint( lib_id );
    }

    m_CurrFootprint = static_cast<FOOTPRINT_PREVIEW_PANEL*>( m_preview_ctrl->GetPreviewPanel() )->GetCurrentFootprint();

    // Send a FP_SELECTION_EVENT event after a footprint change
    wxCommandEvent event( FP_SELECTION_EVENT, GetId() );
    event.SetEventObject( this );

    ProcessWindowEvent( event );
}


void PANEL_FOOTPRINT_CHOOSER::onFootprintChosen( wxCommandEvent& aEvent )
{
    if( m_vendorRow >= 0 && LIB_TREE_MODEL_ADAPTER::IsSourceLibId( m_tree->GetSelectedLibId() ) )
    {
        // Still on its way: chosen when it lands
        if( !m_vendorParts.count( vendorKey( m_vendorRow ) ) )
        {
            m_vendorAcceptWhenFetched = true;
            return;
        }

        m_dbl_click_timer->StartOnce( PANEL_FOOTPRINT_CHOOSER::DblClickDelay );
        return;
    }

    if( m_tree->GetSelectedLibId().IsValid() )
    {
        // Got a selection. We can't just end the modal dialog here, because wx leaks some
        // events back to the parent window (in particular, the MouseUp following a double click).
        //
        // NOW, here's where it gets really fun. wxTreeListCtrl eats MouseUp.  This isn't really
        // feasible to bypass without a fully custom wxDataViewCtrl implementation, and even then
        // might not be fully possible (docs are vague). To get around this, we use a one-shot
        // timer to schedule the dialog close.
        //
        // See PANEL_FOOTPRINT_CHOOSER::onCloseTimer for the other end of this spaghetti noodle.
        m_dbl_click_timer->StartOnce( PANEL_FOOTPRINT_CHOOSER::DblClickDelay );
    }
}


void PANEL_FOOTPRINT_CHOOSER::OnDetailsCharHook( wxKeyEvent& e )
{
    if( m_details && e.GetKeyCode() == 'C' && e.ControlDown() &&
        !e.AltDown() && !e.ShiftDown() && !e.MetaDown() )
    {
        wxString txt = m_details->SelectionToText();
        wxLogNull doNotLog; // disable logging of failed clipboard actions

        if( wxTheClipboard->Open() )
        {
            wxTheClipboard->SetData( new wxTextDataObject( txt ) );
            wxTheClipboard->Flush(); // Allow data to be available after closing KiCad
            wxTheClipboard->Close();
        }
    }
    else
    {
        e.Skip();
    }
}


// ---------------------------------------------------------------------------------- vendor parts


void PANEL_FOOTPRINT_CHOOSER::applyShownSources()
{
    // KiCad's own libraries; the project's libraries stay
    if( COLLAB_VENDOR_PARTS::HiddenSources().contains( "kicad" ) )
        m_adapter->SetHiddenOrigins( { wxS( "official" ) } );
    else
        m_adapter->SetHiddenOrigins( {} );

    if( m_vendorGroup )
        m_vendorGroup->m_Name = COLLAB_VENDOR_PARTS::VendorsGroupName();

    // The vendors are asked again for what is typed (or the recent parts listed again)
    ++m_vendorGeneration;
    m_vendorQuery = wxS( "\x01" );
    clearVendorSelection();
    m_vendorResults = nlohmann::json::array();
    setVendorGroup( wxEmptyString );

    if( m_vendorTimer )
        m_vendorTimer->StartOnce( 10 );
}


void PANEL_FOOTPRINT_CHOOSER::onSearchText( wxCommandEvent& aEvent )
{
    aEvent.Skip();

    if( !m_vendorTimer )
        return;

    // Other text boxes land here too: only a change of the library search text counts
    wxString query = m_tree->GetSearchString();
    query.Trim().Trim( false );

    if( query != m_vendorTypedQuery )
    {
        m_vendorTypedQuery = query;

        // The parts found for the old text go at once (they no longer match what was typed), and
        // the group shows it is searching from the first keystroke, as the web chooser does
        if( !m_vendorResults.empty() || query.length() >= 2 )
        {
            ++m_vendorGeneration;
            m_vendorQuery = wxS( "\x01" ); // so the timer searches again, even for the same text
            clearVendorSelection();
            m_vendorResults = nlohmann::json::array();

            bool signedIn = !COLLAB_AUTH::StoredToken( COLLAB_SESSION::ServerUrl() ).IsEmpty();
            m_vendorSearchingFor = query.length() >= 2 && signedIn ? query : wxString();
            setVendorGroup( wxEmptyString, !m_vendorSearchingFor.IsEmpty() );
        }
    }

    m_vendorTimer->StartOnce( 500 );
}


void PANEL_FOOTPRINT_CHOOSER::setVendorGroup( const wxString& aDesc, bool aSearching )
{
    if( !m_vendorGroup )
        return;

    // Rebuilding the group frees its rows: keep the selection by its LIB_ID
    LIB_ID selected = m_tree->GetSelectedLibId();

    wxString query = aSearching ? m_vendorSearchingFor : m_vendorQuery;

    COLLAB_VENDOR_PARTS::BuildTreeRows( m_vendorResults, query, m_vendorRows, aSearching );
    m_adapter->SetSourceGroupItems( *m_vendorGroup, aDesc, m_vendorRows.rows, m_vendorRows.origins,
                                    aSearching );

    // Score, sort and show the group as the search text has it; the selection stays
    m_tree->Regenerate( true );

    if( selected.IsValid() )
        m_tree->SelectLibId( selected );
}


void PANEL_FOOTPRINT_CHOOSER::onVendorTimer( wxTimerEvent& aEvent )
{
    wxString query = m_tree->GetSearchString();
    query.Trim().Trim( false );

    if( query == m_vendorQuery )
        return;

    m_vendorQuery = query;
    m_vendorTypedQuery = query;
    m_vendorSearchingFor.clear();
    ++m_vendorGeneration;

    if( query.length() < 2 )
    {
        clearVendorSelection();
        m_vendorResults = nlohmann::json::array();
        setVendorGroup( wxEmptyString );

        if( query.IsEmpty() )
            showRecentVendorParts();

        return;
    }

    wxString server = COLLAB_SESSION::ServerUrl();
    wxString token = COLLAB_AUTH::StoredToken( server );

    if( token.IsEmpty() )
    {
        clearVendorSelection();
        m_vendorResults = nlohmann::json::array();
        setVendorGroup( _( "Sign in to Junction to search LCSC, Mouser, DigiKey and Farnell" ) );
        return;
    }

    // Each vendor's parts show as soon as it answers (only parts with a symbol and footprint)
    m_vendorSearchingFor = query;
    setVendorGroup( wxEmptyString, true );

    std::shared_ptr<std::atomic<bool>> alive = m_vendorAlive;
    unsigned                           generation = m_vendorGeneration;

    COLLAB_VENDOR_PARTS::SearchAllVendors( server, token, query,
            [this, alive, generation]( const nlohmann::json& aSoFar, bool aDone )
            {
                if( !alive->load() || generation != m_vendorGeneration )
                    return;

                if( aDone )
                    m_vendorSearchingFor.clear();

                showVendorResults( aSoFar, aDone );
            } );
}


void PANEL_FOOTPRINT_CHOOSER::showRecentVendorParts()
{
    // The vendor parts this person placed lately, on the web or here (as the web chooser lists them)
    wxString server = COLLAB_SESSION::ServerUrl();
    wxString token = COLLAB_AUTH::StoredToken( server );

    if( token.IsEmpty() || !m_vendorGroup )
        return;

    std::shared_ptr<std::atomic<bool>> alive = m_vendorAlive;
    unsigned                           generation = m_vendorGeneration;

    COLLAB_VENDOR_PARTS::FetchRecent( server, token,
            [this, alive, generation]( const std::optional<nlohmann::json>& aAnswer )
            {
                if( !alive->load() || generation != m_vendorGeneration || !aAnswer )
                    return;

                m_vendorResults = COLLAB_VENDOR_PARTS::Results( *aAnswer );
                m_vendorRow = -1;
                setVendorGroup( COLLAB_VENDOR_PARTS::RecentSummary( *aAnswer ) );
            } );
}


void PANEL_FOOTPRINT_CHOOSER::showVendorResults( const nlohmann::json& aAnswer, bool aDone )
{
    // A part still selected is looked up again in the new results by its key
    std::string selectedKey = vendorKey( m_vendorRow );

    m_vendorResults = COLLAB_VENDOR_PARTS::Results( aAnswer );
    m_vendorRow = -1;

    for( int row = 0; row < (int) m_vendorResults.size() && !selectedKey.empty(); ++row )
    {
        if( vendorKey( row ) == selectedKey )
            m_vendorRow = row;
    }

    if( m_vendorRow < 0 && !selectedKey.empty() )
    {
        m_vendorRow = 0;            // so the selection is cleared
        clearVendorSelection();
    }

    if( aDone )
        setVendorGroup( COLLAB_VENDOR_PARTS::ResultsSummary( aAnswer, m_vendorQuery ) );
    else
        setVendorGroup( wxEmptyString, true );
}


std::string PANEL_FOOTPRINT_CHOOSER::vendorKey( int aRow ) const
{
    if( aRow < 0 || !m_vendorResults.is_array() || aRow >= (int) m_vendorResults.size() )
        return std::string();

    return COLLAB_VENDOR_PARTS::Key( m_vendorResults[aRow] );
}


void PANEL_FOOTPRINT_CHOOSER::clearVendorSelection()
{
    if( m_vendorRow < 0 )
        return;

    m_vendorRow = -1;
    m_vendorLibId = LIB_ID();
    m_vendorAcceptWhenFetched = false;
}


void PANEL_FOOTPRINT_CHOOSER::selectVendorRow( int aRow )
{
    std::string key = vendorKey( aRow );

    if( key.empty() )
        return;

    if( aRow != m_vendorRow || key != vendorKey( m_vendorRow ) )
    {
        m_vendorLibId = LIB_ID();
        m_vendorAcceptWhenFetched = false;
    }

    m_vendorRow = aRow;

    if( m_vendorNickname.IsEmpty() )
        m_vendorNickname = COLLAB_VENDOR_PARTS::LibraryNickname( m_frame->Prj() );

    if( auto it = m_vendorParts.find( key ); it != m_vendorParts.end() )
    {
        showVendorPart( it->second );
        return;
    }

    const nlohmann::json& hit = m_vendorResults[aRow];

    // What the search already knows, until the drawings arrive
    if( m_details )
    {
        wxString html;
        html << wxS( "<b>" ) << EscapeHTML( COLLAB_VENDOR_PARTS::ResultTitle( hit ) ) << wxS( "</b><br>" )
             << EscapeHTML( COLLAB_VENDOR_PARTS::Text( hit, "mpn" ) ) << wxS( " &nbsp; " )
             << EscapeHTML( COLLAB_VENDOR_PARTS::Text( hit, "manufacturer" ) ) << wxS( "<br>" )
             << EscapeHTML( COLLAB_VENDOR_PARTS::Text( hit, "description" ) ) << wxS( "<br>" )
             << COLLAB_VENDOR_PARTS::ListingHtml( hit ) << wxS( "<br><i>" )
             << _( "Fetching the part's footprint..." ) << wxS( "</i>" );
        m_details->SetPage( html );
    }

    if( m_preview_ctrl && m_preview_ctrl->IsInitialized() )
        m_preview_ctrl->SetStatusText( _( "Fetching the part's footprint..." ) );

    // Asked for already
    if( !m_vendorFetching.insert( key ).second )
        return;

    wxString vendor = COLLAB_VENDOR_PARTS::Text( hit, "vendor" );
    wxString id = COLLAB_VENDOR_PARTS::Text( hit, "vendor_id" );
    wxString server = COLLAB_SESSION::ServerUrl();
    wxString token = COLLAB_AUTH::StoredToken( server );
    wxString nickname = m_vendorNickname;

    std::shared_ptr<std::atomic<bool>> alive = m_vendorAlive;

    std::thread(
            [this, alive, key, vendor, id, server, token, nickname]()
            {
                COLLAB_REST::ERROR_INFO       error;
                std::optional<nlohmann::json> part = COLLAB_REST::GetPart( server, token, vendor, id, nickname, &error );

                wxTheApp->CallAfter(
                        [this, alive, key, part, error]()
                        {
                            if( !alive->load() )
                                return;

                            m_vendorFetching.erase( key );

                            if( part )
                                m_vendorParts[key] = *part;

                            // Only the row still selected is shown
                            if( vendorKey( m_vendorRow ) != key )
                                return;

                            if( !part )
                            {
                                if( m_preview_ctrl && m_preview_ctrl->IsInitialized() )
                                    m_preview_ctrl->SetStatusText( COLLAB_REST::DescribeError( error ) );

                                m_vendorAcceptWhenFetched = false;
                                return;
                            }

                            showVendorPart( *part );

                            if( m_vendorAcceptWhenFetched )
                            {
                                m_vendorAcceptWhenFetched = false;

                                if( AcceptVendorPart() )
                                    m_acceptHandler();
                            }
                        } );
            } )
            .detach();
}


void PANEL_FOOTPRINT_CHOOSER::showVendorPart( const nlohmann::json& aPart )
{
    const nlohmann::json cad = aPart.is_object() ? aPart.value( "cad", nlohmann::json() ) : nlohmann::json();
    const nlohmann::json fp = cad.is_object() ? cad.value( "footprint", nlohmann::json() ) : nlohmann::json();
    wxString             fpid = COLLAB_VENDOR_PARTS::Text( fp, "fpid" );
    std::string          text = fp.is_object() ? fp.value( "sexpr", std::string() ) : std::string();

    m_vendorFootprint.reset();
    wxString status;

    if( fpid.IsEmpty() )
    {
        status = _( "No vendor publishes a footprint for this part." );
    }
    else if( text.empty() || !fpid.StartsWith( m_vendorNickname + wxS( ":" ) ) )
    {
        // A KiCad standard footprint (passives): in KiCad's libraries already
    }
    else
    {
        try
        {
            PCB_IO_KICAD_SEXPR io;
            BOARD_ITEM*        parsed = io.Parse( wxString::FromUTF8( text ) );

            if( FOOTPRINT* footprint = dynamic_cast<FOOTPRINT*>( parsed ) )
            {
                LIB_ID id;
                id.Parse( fpid );
                footprint->SetFPID( id );
                m_vendorFootprint.reset( footprint );
            }
            else
            {
                delete parsed;
            }
        }
        catch( const IO_ERROR& ioe )
        {
            status = wxString::Format( _( "The part's footprint could not be read: %s" ), ioe.What() );
        }

        if( !m_vendorFootprint && status.IsEmpty() )
            status = _( "The part's footprint could not be read." );
    }

    if( m_preview_ctrl && m_preview_ctrl->IsInitialized() )
    {
        if( !status.IsEmpty() )
        {
            m_preview_ctrl->SetStatusText( status );
        }
        else if( m_vendorFootprint )
        {
            m_preview_ctrl->DisplayFootprints( m_vendorFootprint, nullptr );
        }
        else
        {
            LIB_ID id;
            id.Parse( fpid );
            m_preview_ctrl->ClearStatus();
            m_preview_ctrl->DisplayFootprint( id );
        }

        m_CurrFootprint = static_cast<FOOTPRINT_PREVIEW_PANEL*>( m_preview_ctrl->GetPreviewPanel() )->GetCurrentFootprint();
    }

    if( m_details && m_vendorRow >= 0 )
    {
        const nlohmann::json& hit = m_vendorResults[m_vendorRow];
        wxString              html;

        html << wxS( "<b>" ) << EscapeHTML( COLLAB_VENDOR_PARTS::ResultTitle( hit ) ) << wxS( "</b><br>" )
             << EscapeHTML( COLLAB_VENDOR_PARTS::Text( aPart, "mpn" ) ) << wxS( " &nbsp; " )
             << EscapeHTML( COLLAB_VENDOR_PARTS::Text( aPart, "manufacturer" ) ) << wxS( "<br>" )
             << EscapeHTML( COLLAB_VENDOR_PARTS::Text( aPart, "description" ) ) << wxS( "<br>" );

        if( !COLLAB_VENDOR_PARTS::Text( aPart, "package" ).IsEmpty() )
        {
            html << _( "Package:" ) << wxS( " " ) << EscapeHTML( COLLAB_VENDOR_PARTS::Text( aPart, "package" ) )
                 << wxS( "<br>" );
        }

        html << COLLAB_VENDOR_PARTS::ListingHtml( hit );

        if( !COLLAB_VENDOR_PARTS::Text( aPart, "url" ).IsEmpty() )
        {
            html << wxS( "<a href=\"" ) << EscapeHTML( COLLAB_VENDOR_PARTS::Text( aPart, "url" ) ) << wxS( "\">" )
                 << _( "Vendor page" ) << wxS( "</a><br>" );
        }

        if( !fpid.IsEmpty() )
        {
            html << wxS( "<br>" );

            if( m_vendorFootprint )
                html << wxString::Format( _( "Kept in the project as %s when you place it." ), EscapeHTML( fpid ) );
            else
                html << wxString::Format( _( "Footprint: %s" ), EscapeHTML( fpid ) );
        }

        m_details->SetPage( html );
    }

    // Send a FP_SELECTION_EVENT event after a footprint change (the 3D view follows)
    wxCommandEvent event( FP_SELECTION_EVENT, GetId() );
    event.SetEventObject( this );
    ProcessWindowEvent( event );
}


bool PANEL_FOOTPRINT_CHOOSER::AcceptVendorPart()
{
    if( m_vendorRow < 0 || m_vendorLibId.IsValid() )
        return true;

    std::string key = vendorKey( m_vendorRow );

    if( key.empty() )
        return true;

    auto it = m_vendorParts.find( key );

    if( it == m_vendorParts.end() )
    {
        // OK before the drawings arrived: fetch them now
        wxBusyCursor            busy;
        const nlohmann::json&   hit = m_vendorResults[m_vendorRow];
        wxString                server = COLLAB_SESSION::ServerUrl();
        COLLAB_REST::ERROR_INFO error;

        std::optional<nlohmann::json> part =
                COLLAB_REST::GetPart( server, COLLAB_AUTH::StoredToken( server ), COLLAB_VENDOR_PARTS::Text( hit, "vendor" ),
                                      COLLAB_VENDOR_PARTS::Text( hit, "vendor_id" ), m_vendorNickname, &error );

        if( !part )
        {
            DisplayErrorMessage( this, _( "The vendor part could not be fetched." ),
                                 COLLAB_REST::DescribeError( error ) );
            return false;
        }

        it = m_vendorParts.emplace( key, *part ).first;
    }

    wxString error;
    LIB_ID   id;
    bool     ok;

    {
        wxBusyCursor busy;
        ok = COLLAB_VENDOR_PARTS::InstallFootprint( m_frame->Prj(), it->second, m_vendorNickname, id, error );
    }

    if( ok && !id.IsValid() )
        error = _( "No vendor publishes a footprint for this part." );

    if( !ok || !id.IsValid() )
    {
        DisplayErrorMessage( this, _( "The vendor part's footprint could not be added to the project." ), error );
        return false;
    }

    // The library now holds it: the board loads it like any other footprint
    if( FOOTPRINT_LIBRARY_ADAPTER* footprints = PROJECT_PCB::FootprintLibAdapter( &m_frame->Prj() ) )
    {
        footprints->AsyncLoad();
        footprints->BlockUntilLoaded();
        footprints->RefreshChangedLibraries();
    }

    m_vendorLibId = id;

    // Placed: first in the person's recent vendor parts, here and on the web
    wxString server = COLLAB_SESSION::ServerUrl();
    COLLAB_VENDOR_PARTS::RememberRecent( server, COLLAB_AUTH::StoredToken( server ), m_vendorResults[m_vendorRow] );

    return true;
}
