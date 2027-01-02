/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2017 Jean-Pierre Charras, jp.charras at wanadoo.fr
 * Copyright (C) 2013 CERN (www.cern.ch)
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

#include <engine_host/engine_host.h>
#include "kicad_id.h"
#include "pcm.h"
#include "pgm_kicad.h"
#include "project_tree.h"
#include "project_tree_item.h"
#include "project_tree_pane.h"
#include <collab/collab_product.h>
#include "online_projects_pane.h"
#include "dialogs/dialog_collab_sync.h"
#include <collab/collab_project.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
#include <collab/collab_stdlibs.h>
#include <paths.h>
#include <mutex>
#include <thread>
#include <wx/richmsgdlg.h>
#include <wx/timer.h>
#include <wx/button.h>
#include <wx/dialog.h>
#include <wx/display.h>
#include <wx/gauge.h>
#include <wx/log.h>
#include <wx/sizer.h>
#include <wx/stattext.h>
#include <wx/clipbrd.h>
#include <dialogs/dialog_git_mr_review.h>
#include <widgets/git_commit_pane.h>
#include "local_history_pane.h"
#include "widgets/bitmap_button.h"

#include <advanced_config.h>
#include <background_jobs_monitor.h>
#include <bitmaps.h>
#include <build_version.h>
#include <confirm.h>
#include <dialogs/panel_kicad_launcher.h>
#include <dialogs/panel_jobset.h>
#include <dialogs/dialog_edit_cfg.h>
#include <local_history.h>
#include <widgets/wx_progress_reporters.h>
#include <wx/msgdlg.h>
#include <eda_base_frame.h>
#include <executable_names.h>
#include <file_history.h>
#include <local_history.h>
#include <policy_keys.h>
#include <gestfich.h>
#include <kiplatform/app.h>
#include <kiplatform/environment.h>
#include <kiplatform/ui.h>
#include <kiplatform/policy.h>
#include <build_version.h>
#include <jobs/scratch_doc.h>
#include <kiid.h>
#include <kiway.h>
#include <kiface_services.h>
#include <wx/dir.h>
#include <kiway_mail.h>
#include <launch_ext.h>
#include <lib_id.h>
#include <lockfile.h>
#include <mail_type.h>
#include <notifications_manager.h>
#include <reporter.h>
#include <project/project_file.h>
#include <project/project_local_settings.h>
#include <sch_file_versions.h>
#include <settings/common_settings.h>
#include <widgets/mdw_status_pill.h>
#include <mdw/client/mdw_client.h>
#include <mdw/client/mdw_event_notice.h>
#include <mdw/client/mdw_source.h>
#include <settings/settings_manager.h>
#include <tool/action_manager.h>
#include <tool/action_toolbar.h>
#include <tool/common_control.h>
#include <tool/tool_dispatcher.h>
#include <tool/tool_manager.h>
#include <tools/kicad_manager_actions.h>
#include <tools/kicad_manager_control.h>
#include <toolbars_kicad_manager.h>
#include <wildcards_and_files_ext.h>
#include <widgets/app_progress_dialog.h>
#include <widgets/kistatusbar.h>
#include <widgets/ui_common.h>
#include <widgets/wx_infobar.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/dnd.h>
#include <wx/process.h>
#include <wx/regex.h>
#include <wx/textfile.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include "desktop_update.h"
#include "update_manager.h"
#include <jobs/jobset.h>
#include <widgets/wx_aui_art_providers.h>

#include <../pcbnew/pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>   // for SEXPR_BOARD_FILE_VERSION def


#ifdef __WXMAC__
#include <MacTypes.h>
#include <ApplicationServices/ApplicationServices.h>
#include <picosha2.h>
#endif

#include "kicad_manager_frame.h"
#include "settings/kicad_settings.h"

#include <project/project_file.h>


#define EDITORS_CAPTION _( "Editors" )
#define PROJECT_FILES_CAPTION _( "Project Files" )

#define ID_INIT_WATCHED_PATHS 52913

#define SEP()   wxFileName::GetPathSeparator()


// Menubar and toolbar event table
/// What the standard libraries download worker and the window share.
struct STDLIBS_DOWNLOAD_STATE
{
    std::shared_ptr<BACKGROUND_JOB> job;
    std::atomic<bool>               stop{ false };
    std::atomic<bool>               done{ false };

    std::mutex mutex;
    wxString   message;
};


/// The one download of the standard libraries, while it runs.
static std::shared_ptr<STDLIBS_DOWNLOAD_STATE> s_stdlibsDownload;

static const wxString STDLIBS_NOTIFICATION = wxS( "junction-standard-libraries" );


BEGIN_EVENT_TABLE( KICAD_MANAGER_FRAME, EDA_BASE_FRAME )
    // Window events
    EVT_SIZE( KICAD_MANAGER_FRAME::OnSize )
    EVT_IDLE( KICAD_MANAGER_FRAME::OnIdle )

    // Menu events
    EVT_MENU( wxID_EXIT, KICAD_MANAGER_FRAME::OnExit )
    EVT_MENU( ID_EDIT_LOCAL_FILE_IN_TEXT_EDITOR, KICAD_MANAGER_FRAME::OnOpenFileInTextEditor )
    EVT_MENU( ID_EDIT_ADVANCED_CFG, KICAD_MANAGER_FRAME::OnEditAdvancedCfg )
    EVT_MENU( ID_DOWNLOAD_STANDARD_LIBRARIES, KICAD_MANAGER_FRAME::OnDownloadStandardLibraries )
    EVT_MENU( ID_IMPORT_CADSTAR_ARCHIVE_PROJECT, KICAD_MANAGER_FRAME::OnImportCadstarArchiveFiles )
    EVT_MENU( ID_IMPORT_EAGLE_PROJECT, KICAD_MANAGER_FRAME::OnImportEagleFiles )
    EVT_MENU( ID_IMPORT_EASYEDA_PROJECT, KICAD_MANAGER_FRAME::OnImportEasyEdaFiles )
    EVT_MENU( ID_IMPORT_EASYEDAPRO_PROJECT, KICAD_MANAGER_FRAME::OnImportEasyEdaProFiles )
    EVT_MENU( ID_IMPORT_ALTIUM_PROJECT, KICAD_MANAGER_FRAME::OnImportAltiumProjectFiles )
    EVT_MENU( ID_IMPORT_PADS_PROJECT, KICAD_MANAGER_FRAME::OnImportPadsProjectFiles )
    EVT_MENU( ID_IMPORT_PCAD_PROJECT, KICAD_MANAGER_FRAME::OnImportPcadProjectFiles )
    EVT_MENU( ID_IMPORT_GEDA_PROJECT, KICAD_MANAGER_FRAME::OnImportGedaFiles )
    EVT_MENU( ID_IMPORT_DIPTRACE_PROJECT, KICAD_MANAGER_FRAME::OnImportDipTraceFiles )
    EVT_MENU( ID_IMPORT_EASYPC_PROJECT, KICAD_MANAGER_FRAME::OnImportEasyPcFiles )
    EVT_MENU( ID_IMPORT_TARGET3001_PROJECT, KICAD_MANAGER_FRAME::OnImportTarget3001Files )
    EVT_MENU( ID_IMPORT_ORCAD_PROJECT, KICAD_MANAGER_FRAME::OnImportOrcadFiles )
    EVT_MENU( ID_COMPARE_PROJECT_BRANCHES,
              KICAD_MANAGER_FRAME::OnCompareProjectBranches )

    // Range menu events
    EVT_MENU_RANGE( ID_FILE1, ID_FILEMAX, KICAD_MANAGER_FRAME::OnFileHistory )
    EVT_MENU( ID_FILE_LIST_CLEAR, KICAD_MANAGER_FRAME::OnClearFileHistory )

    // Special functions
    EVT_MENU( ID_INIT_WATCHED_PATHS, KICAD_MANAGER_FRAME::OnChangeWatchedPaths )

    // Drop files event
    EVT_DROP_FILES( KICAD_MANAGER_FRAME::OnDropFiles )

END_EVENT_TABLE()

// See below the purpose of this include
#include <wx/xml/xml.h>

KICAD_MANAGER_FRAME::KICAD_MANAGER_FRAME( wxWindow* parent, const wxString& title, const wxPoint& pos,
                                          const wxSize& size ) :
        EDA_BASE_FRAME( parent, KICAD_MAIN_FRAME_T, title, pos, size, KICAD_DEFAULT_DRAWFRAME_STYLE,
                        KICAD_MANAGER_FRAME_NAME, &::Kiway, unityScale ),
        m_openSavedWindows( false ),
        m_updateChecksStarted( false ),
        m_restoredFromHistory( false ),
        m_active_project( false ),
        m_showHistoryPanel( false ),
        m_showGitCommitPanel( true ),
        m_projectTreePane( nullptr ),
        m_historyPane( nullptr ),
        m_onlinePane( nullptr ),
        m_showOnlinePanel( true ),
        m_gitCommitPane( nullptr ),
        m_launcher( nullptr ),
        m_lastToolbarIconSize( 0 ),
        m_pcmButton( nullptr ),
        m_pcmUpdateCount( 0 )
{
    const int defaultLeftWinWidth = FromDIP( 250 );

    m_leftWinWidth = defaultLeftWinWidth; // Default value
    m_aboutTitle = "Junction";

#ifdef __WXMAC__
    m_emptyExtraWindow = KIPLATFORM::APP::IsAnotherInstanceRunning();
#endif

    // JPC: A very ugly hack to fix an issue on Linux: if the wxbase315u_xml_gcc_custom.so is
    // used **only** in PCM, it is not found in some cases at run time.
    // So just use it in the main module to avoid a not found issue
    // wxbase315u_xml_gcc_custom shared object when launching Kicad
    wxXmlDocument dummy;

    // Create the status line (bottom of the frame).  Left half is for project name; right half
    // is for Reporter (currently used by archiver/unarchiver and PCM).
    // Note: this is a KISTATUSBAR status bar. Therefore the specified number of fields
    // is the extra number of fields, not the full field count.
    // We need here 3 fields for the project name, the Design Workspace pill and an info field
    // (specific to Windows) that must stay the last one so a background job label clears it
    CreateStatusBar( 3 );
    Pgm().GetBackgroundJobMonitor().RegisterStatusBar( (KISTATUSBAR*) GetStatusBar() );
    Pgm().GetNotificationsManager().RegisterStatusBar( (KISTATUSBAR*) GetStatusBar() );
    Pgm().RegisterLibraryLoadStatusBar( (KISTATUSBAR*) GetStatusBar() );
    GetStatusBar()->SetFont( KIUI::GetStatusFont( this ) );

    m_workspacePill = new MDW_STATUS_PILL( GetStatusBar() );
    m_workspacePill->PlaceInStatusBar( 1 );
    m_workspacePill->SetShowInVersionControl(
            [this]()
            {
                if( !GitCommitPaneShown() )
                    ToggleGitCommitPane();
            } );

    m_backendEvents = MDW_CLIENT::Get().Subscribe( this,
                                                   [this]( const MDW_EVENT& aEvent )
                                                   {
                                                       onBackendEvent( aEvent );
                                                   } );

    m_connections = MDW_CLIENT::Get().SubscribeConnections( this,
                                                            [this]( const wxString& aProjectPath )
                                                            {
                                                                onConnectionChanged( aProjectPath );
                                                            } );

    // Give an icon
    wxIcon icon;
    wxIconBundle icon_bundle;

    if( IsNightlyVersion())
    {
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad_nightly, 48 ) );
        icon_bundle.AddIcon( icon );
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad_nightly, 128 ) );
        icon_bundle.AddIcon( icon );
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad_nightly, 256 ) );
        icon_bundle.AddIcon( icon );
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad_nightly_32 ) );
        icon_bundle.AddIcon( icon );
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad_nightly_16 ) );
        icon_bundle.AddIcon( icon );
    }
    else
    {
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad, 48 ) );
        icon_bundle.AddIcon( icon );
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad, 128 ) );
        icon_bundle.AddIcon( icon );
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad, 256 ) );
        icon_bundle.AddIcon( icon );
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad_32 ) );
        icon_bundle.AddIcon( icon );
        icon.CopyFromBitmap( KiBitmap( BITMAPS::icon_kicad_16 ) );
        icon_bundle.AddIcon( icon );
    }

    SetIcons( icon_bundle );

    // Load the settings
    LoadSettings( config() );

    // Left window: is the box which display tree project
    m_projectTreePane = new PROJECT_TREE_PANE( this );

    setupTools();
    setupUIConditions();

    m_toolbarSettings = GetToolbarSettings<KICAD_MANAGER_TOOLBAR_SETTINGS>( "kicad-toolbars" );
    configureToolbars();
    RecreateToolbars();
    ReCreateMenuBar();

    m_auimgr.SetManagedWindow( this );
    m_auimgr.SetFlags( wxAUI_MGR_LIVE_RESIZE );

    m_auimgr.AddPane( m_tbLeft, EDA_PANE().VToolbar().Name( "TopMainToolbar" ).Left().Layer( 2 ) );

    // Leave room for the toolbar, sashes and a readable launcher with its update bar. On first
    // launch the frame will be fitted to its contents below, up to the width of the display.
    const auto& state = config()->m_Window.state;
    const bool  firstRun = state.size_x == 0 && state.size_y == 0;
    const int   width = firstRun || state.maximized ? wxDisplay( this ).GetClientArea().GetWidth()
                                                    : GetClientSize().x;
    const int   dockSpace = width - FromDIP( 440 );
    const int   onlineWidth = std::clamp( dockSpace / 2, FromDIP( 300 ), FromDIP( 380 ) );
    const int   leftLimit = std::max( defaultLeftWinWidth, dockSpace - ( m_showOnlinePanel ? onlineWidth : 0 ) );

    // There is no wxAUIPaneInfo::SetSize(), but a trick is to use MinSize() to set the required pane width,
    // and after give a reasonable MinSize value.
    m_auimgr.AddPane( m_projectTreePane,
                      EDA_PANE().Palette().Name( "ProjectTree" ).Left().Layer( 1 )
                                .Caption( PROJECT_FILES_CAPTION ).PaneBorder( false )
                                .MinSize( std::min( m_leftWinWidth, leftLimit ), -1 )
                                .Floatable( false ).Movable( false ) );

    m_historyPane = new LOCAL_HISTORY_PANE( this );
    m_auimgr.AddPane( m_historyPane,
                      EDA_PANE().Palette().Name( "LocalHistory" ).Left().Layer( 1 ).Position( 1 )
                                .Caption( _( "Local History" ) ).PaneBorder( false )
                                .Floatable( false ).Movable( false ).CloseButton( true ).Hide() );

    if( m_showHistoryPanel )
        m_auimgr.GetPane( m_historyPane ).Show();

    m_gitCommitPane = new GIT_COMMIT_PANE( this );

    // The commit form shares the tree's dock. Let long rows scroll on small screens instead
    // of forcing the entire dock to the width of the widest row.
    const int gitWidth = std::min( m_gitCommitPane->GetMinDockWidth(), leftLimit );

    if( gitWidth < m_gitCommitPane->GetMinDockWidth() )
        m_gitCommitPane->SetScrollRate( FromDIP( 10 ), FromDIP( 10 ) );

    m_gitCommitPane->SetStartVersionControlHandler(
            [this]()
            {
                m_projectTreePane->StartVersionControl();
            } );
    m_auimgr.AddPane( m_gitCommitPane, EDA_PANE()
                                               .Palette()
                                               .Name( GitCommitPaneName() )
                                               .Left()
                                               .Layer( 1 )
                                               .Position( 2 )
                                               .Caption( _( "Version Control" ) )
                                               .BestSize( std::min( m_gitCommitPane->GetSize().x, leftLimit ), -1 )
                                               .MinSize( gitWidth, -1 )
                                               .PaneBorder( false )
                                               .Floatable( false )
                                               .Movable( false )
                                               .CloseButton( true )
                                               .Hide() );

    if( m_showGitCommitPanel )
        m_auimgr.GetPane( m_gitCommitPane ).Show();

    // Refresh the changed-file list when the user returns to the project manager, since
    // edits are made in the separate editor windows.
    Bind( wxEVT_ACTIVATE,
          [this]( wxActivateEvent& aEvent )
          {
              aEvent.Skip();

              // Reading the status walks the repository, so only do it for a pane the user can
              // actually see. Showing the pane refreshes it, so the gate cannot leave it stale.
              if( aEvent.GetActive() && GitCommitPaneShown() )
                  m_gitCommitPane->RefreshFileList();

              // Projects shared with us, renamed or deleted elsewhere show up when the
              // user comes back, without a Refresh.
              if( aEvent.GetActive() && m_onlinePane )
                  m_onlinePane->RefreshIfStale();
          } );

    // The cloud, docked beside the editors rather than behind a menu: the account, the
    // project open here and whether it syncs, and every online project.
    m_onlinePane = new ONLINE_PROJECTS_PANE( this );
    m_auimgr.AddPane( m_onlinePane, EDA_PANE()
                                            .Palette()
                                            .Name( "OnlineProjects" )
                                            .Right()
                                            .Layer( 1 )
                                            .Caption( _( "Online Projects" ) )
                                            .PaneBorder( false )
                                            .BestSize( onlineWidth, -1 )
                                            .MinSize( FromDIP( wxSize( 300, 200 ) ) )
                                            .Floatable( false )
                                            .Movable( false )
                                            .CloseButton( true )
                                            .Hide() );

    if( m_showOnlinePanel )
        m_auimgr.GetPane( m_onlinePane ).Show();

    wxSize client_size = GetClientSize();
    m_notebook = new wxAuiNotebook( this, wxID_ANY, wxPoint( client_size.x, client_size.y ),
                                    FromDIP( wxSize( 700, 590 ) ),
                                    wxAUI_NB_TOP | wxAUI_NB_CLOSE_ON_ALL_TABS | wxAUI_NB_TAB_MOVE
                                            | wxAUI_NB_SCROLL_BUTTONS | wxNO_BORDER );

    m_notebook->SetArtProvider( new WX_AUI_TAB_ART() );

    m_notebook->Bind( wxEVT_AUINOTEBOOK_PAGE_CLOSE, &KICAD_MANAGER_FRAME::onNotebookPageCloseRequest, this );
    m_notebook->Bind( wxEVT_AUINOTEBOOK_PAGE_CLOSED, &KICAD_MANAGER_FRAME::onNotebookPageCountChanged, this );
    m_launcher = new PANEL_KICAD_LAUNCHER( m_notebook );

    m_notebook->Freeze();
    m_launcher->SetClosable( false );
    m_notebook->AddPage( m_launcher, EDITORS_CAPTION, false );
    m_notebook->SetTabCtrlHeight( 0 );
    m_notebook->Thaw();

    // The infobar shares a pane with the notebook, since the frame has no canvas to overlay it on
    EDA_INFOBAR_PANEL* infoBarPanel = new EDA_INFOBAR_PANEL( this );

    // Anchored to the panel so the bar spans the launcher pane, not the whole frame
    m_infoBar = new WX_INFOBAR( infoBarPanel );

    infoBarPanel->AddInfoBar( m_infoBar );
    infoBarPanel->AddOtherItem( m_notebook );

    m_auimgr.AddPane( infoBarPanel, EDA_PANE()
                                            .Canvas()
                                            .Name( "Editors" )
                                            .Center()
                                            .Caption( EDITORS_CAPTION )
                                            .PaneBorder( false )
                                            .MinSize( m_notebook->GetBestSize() ) );

    m_auimgr.Update();

    // Now the actual m_projectTreePane size is set, give it a reasonable min width
    m_auimgr.GetPane( m_projectTreePane ).MinSize( defaultLeftWinWidth, FromDIP( 80 ) );


    wxSizer* mainSizer = GetSizer();

    // Only fit the initial window size the first time KiCad is run.
    if( mainSizer && firstRun )
    {
        Layout();
        mainSizer->Fit( this );
        Center();
    }

    if( ADVANCED_CFG::GetCfg().m_HideVersionFromTitle )
        SetTitle( KICAD_COLLAB_PRODUCT_NAME );
    else
        SetTitle( wxString( KICAD_COLLAB_PRODUCT_NAME " " ) + KICAD_COLLAB_PRODUCT_VERSION );

    // Do not let the messages window have initial focus
    m_projectTreePane->SetFocus();

    // Init for dropping files
    m_acceptedExts.emplace( FILEEXT::ProjectFileExtension, &KICAD_MANAGER_ACTIONS::loadProject );
    m_acceptedExts.emplace( FILEEXT::LegacyProjectFileExtension, &KICAD_MANAGER_ACTIONS::loadProject );

    // Gerber files
    // Note that all gerber files are aliased as GerberFileExtension
    m_acceptedExts.emplace( FILEEXT::GerberFileExtension, &KICAD_MANAGER_ACTIONS::viewDroppedGerbers );
    m_acceptedExts.emplace( FILEEXT::GerberJobFileExtension, &KICAD_MANAGER_ACTIONS::viewDroppedGerbers );
    m_acceptedExts.emplace( FILEEXT::DrillFileExtension, &KICAD_MANAGER_ACTIONS::viewDroppedGerbers );

    DragAcceptFiles( true );

    // On a computer with no KiCad there are no symbols or footprints to place: offer them once
    // the window is up.
    if( ( COLLAB_STDLIBS::Interrupted()
          || ( COLLAB_STDLIBS::Needed() && !COLLAB_STDLIBS::Declined() ) )
        && !wxGetEnv( wxS( "JUNCTION_NO_LIBRARY_OFFER" ), nullptr )
        && !wxGetEnv( wxS( "JX_UPDATE_TEST" ), nullptr ) )
    {
        CallAfter(
                [this]()
                {
                    offerStandardLibraries();
                } );
    }
}


void KICAD_MANAGER_FRAME::offerStandardLibraries()
{
    // The first-run setup (or any other dialog) goes first: ask once it is out of the way.
    for( wxWindow* window : wxTopLevelWindows )
    {
        wxDialog* dialog = dynamic_cast<wxDialog*>( window );

        if( dialog && dialog->IsShown() && dialog->IsModal() )
        {
            std::shared_ptr<bool> alive = m_collabAlive;

            // Look again in a moment.  The timer is deleted once it has fired, from the event
            // loop and not from inside its own handler.
            wxTimer* timer = new wxTimer();

            timer->Bind( wxEVT_TIMER,
                    [this, alive, timer]( wxTimerEvent& )
                    {
                        if( wxTheApp )
                            wxTheApp->CallAfter( [timer]() { delete timer; } );

                        if( *alive )
                            offerStandardLibraries();
                    } );

            timer->StartOnce( 1000 );

            return;
        }
    }

    DownloadStandardLibraries( true );
}


KICAD_MANAGER_FRAME::~KICAD_MANAGER_FRAME()
{
    *m_collabAlive = false;   // drop async identity results after this point

    // A library download that is still running is put down cleanly: it counts as interrupted
    // and continues at the next start.  The worker stops at its next step, which is quick.
    if( std::shared_ptr<STDLIBS_DOWNLOAD_STATE> download = s_stdlibsDownload )
    {
        COLLAB_STDLIBS::Suspend();
        download->stop = true;

        for( int i = 0; i < 50 && !download->done; i++ )
            wxMilliSleep( 100 );

        Pgm().GetBackgroundJobMonitor().Remove( download->job );
        s_stdlibsDownload.reset();
    }

    Unbind( wxEVT_CHAR, &TOOL_DISPATCHER::DispatchWxEvent, m_toolDispatcher );
    Unbind( wxEVT_CHAR_HOOK, &TOOL_DISPATCHER::DispatchWxEvent, m_toolDispatcher );

    m_notebook->Unbind( wxEVT_AUINOTEBOOK_PAGE_CLOSE, &KICAD_MANAGER_FRAME::onNotebookPageCloseRequest, this );
    m_notebook->Unbind( wxEVT_AUINOTEBOOK_PAGE_CLOSED, &KICAD_MANAGER_FRAME::onNotebookPageCountChanged, this );

    Pgm().GetBackgroundJobMonitor().UnregisterStatusBar( (KISTATUSBAR*) GetStatusBar() );
    Pgm().GetNotificationsManager().UnregisterStatusBar( (KISTATUSBAR*) GetStatusBar() );
    Pgm().UnregisterLibraryLoadStatusBar( (KISTATUSBAR*) GetStatusBar() );

    m_backendEvents.Reset();
    m_connections.Reset();

    // Shutdown all running tools
    if( m_toolManager )
        m_toolManager->ShutdownAllTools();

    if( m_pcm )
        m_pcm->StopBackgroundUpdate();

    // Stop the update manager before tearing down the AUI framework: it uses the infobar, and its
    // thread the status bar's jobs
    m_updateManager.reset();

    delete m_actions;
    delete m_toolManager;
    delete m_toolDispatcher;

    m_auimgr.UnInit();
}

void KICAD_MANAGER_FRAME::HideTabsIfNeeded()
{
    if( m_notebook->GetPageCount() == 1 )
        m_notebook->SetTabCtrlHeight( 0 );
    else
        m_notebook->SetTabCtrlHeight( -1 );
}


void KICAD_MANAGER_FRAME::onNotebookPageCountChanged( wxAuiNotebookEvent& evt )
{
    HideTabsIfNeeded();
}


void KICAD_MANAGER_FRAME::onNotebookPageCloseRequest( wxAuiNotebookEvent& evt )
{
    wxAuiNotebook* notebook = (wxAuiNotebook*) evt.GetEventObject();
    wxWindow*      page = notebook->GetPage( evt.GetSelection() );

    if( PANEL_NOTEBOOK_BASE* panel = dynamic_cast<PANEL_NOTEBOOK_BASE*>( page ) )
    {
        if( panel->GetClosable() )
        {
            if( !panel->GetCanClose() )
                evt.Veto();

            CallAfter(
                    [this]()
                    {
                        SaveOpenJobSetsToLocalSettings();
                    } );
        }
        else
        {
            evt.Veto();
        }
    }
}


wxStatusBar* KICAD_MANAGER_FRAME::OnCreateStatusBar( int number, long style, wxWindowID id,
                                                     const wxString& name )
{
    KISTATUSBAR* sb = new KISTATUSBAR( number, this, id,
                                       static_cast<KISTATUSBAR::STYLE_FLAGS>( KISTATUSBAR::NOTIFICATION_ICON
                                                                            | KISTATUSBAR::CANCEL_BUTTON
                                                                            | KISTATUSBAR::WARNING_ICON ) );

    size_t sbFieldCnt = static_cast<size_t>( sb->GetFieldsCount() );
    std::vector<int> sbFieldSizes( sbFieldCnt );

    for( size_t i = 0; i < sbFieldCnt; i++ )
        sbFieldSizes[i] = sb->GetStatusWidth( static_cast<int>( i ) );

    // Field 0 (the project path) is the only stretchable field so it uses all the leftover width
    // before ellipsizing. Field 2 gets a fixed width sized to its watcher text; longer content
    // (archive progress) is ellipsized rather than allowed to steal the path's width.
    if( sbFieldCnt > 0 )
        sbFieldSizes[0] = -1;

    // The workspace pill widens its field only while it is shown
    if( sbFieldCnt > 1 )
        sbFieldSizes[1] = 0;

    if( sbFieldCnt > 2 )
    {
        int margin = KIUI::GetTextSize( wxT( "XX" ), sb ).x;
        int watcherWidth = std::max( KIUI::GetTextSize( _( "Local path: monitoring folder changes" ), sb ).x,
                                     KIUI::GetTextSize( _( "Network path: not monitoring folder changes" ), sb ).x );

        sbFieldSizes[2] = watcherWidth + margin;
    }

    sb->SetStatusWidths( sbFieldCnt, sbFieldSizes.data() );

    return sb;
}


void KICAD_MANAGER_FRAME::CreatePCM()
{
    // creates the PLUGIN_CONTENT_MANAGER, if not exists
    if( m_pcm )
        return;

    m_pcm = std::make_shared<PLUGIN_CONTENT_MANAGER>(
            [this]( int aUpdateCount )
            {
                if( Pgm().m_Quitting )
                    return;

                m_pcmUpdateCount = aUpdateCount;

                if( aUpdateCount > 0 )
                {
                    Pgm().GetNotificationsManager().CreateOrUpdate(
                            wxS( "pcm" ),
                            _( "PCM Updates Available" ),
                            wxString::Format( _( "%d package update(s) available" ), aUpdateCount ),
                            wxT( "" ) );
                }
                else
                {
                    Pgm().GetNotificationsManager().Remove( wxS( "pcm" ) );
                }

                CallAfter(
                        [this]()
                        {
                            updatePcmButtonBadge();
                        } );
            });

    m_pcm->SetRepositoryList( kicadSettings()->m_PcmRepositories );
}


void KICAD_MANAGER_FRAME::setupTools()
{
    // Create the manager
    m_toolManager = new TOOL_MANAGER;
    m_toolManager->SetEnvironment( nullptr, nullptr, nullptr, config(), this );
    m_actions = new KICAD_MANAGER_ACTIONS();

    m_toolDispatcher = new TOOL_DISPATCHER( m_toolManager );

    // Attach the events to the tool dispatcher
    Bind( wxEVT_CHAR, &TOOL_DISPATCHER::DispatchWxEvent, m_toolDispatcher );
    Bind( wxEVT_CHAR_HOOK, &TOOL_DISPATCHER::DispatchWxEvent, m_toolDispatcher );

    // Register tools
    m_toolManager->RegisterTool( new COMMON_CONTROL );
    m_toolManager->RegisterTool( new KICAD_MANAGER_CONTROL );
    m_toolManager->InitTools();
}


void KICAD_MANAGER_FRAME::setupUIConditions()
{
    EDA_BASE_FRAME::setupUIConditions();

    ACTION_MANAGER* manager = m_toolManager->GetActionManager();

    wxCHECK2( manager, return );

    auto activeProject =
            [this] ( const SELECTION& )
            {
                return m_active_project;
            };

#define ENABLE( x ) ACTION_CONDITIONS().Enable( x )

    ACTION_CONDITIONS activeProjectCond;
    activeProjectCond.Enable( activeProject );

    manager->SetConditions( ACTIONS::saveAs,                       activeProjectCond );
    manager->SetConditions( ACTIONS::exportForOlderVersion, activeProjectCond );
    manager->SetConditions( KICAD_MANAGER_ACTIONS::closeProject,   activeProjectCond );
    manager->SetConditions( KICAD_MANAGER_ACTIONS::archiveProject, activeProjectCond );
    manager->SetConditions( KICAD_MANAGER_ACTIONS::newJobsetFile,  activeProjectCond );
    manager->SetConditions( KICAD_MANAGER_ACTIONS::openJobsetFile, activeProjectCond );

    auto historyCond =
            [this]( const SELECTION& )
            {
                return HistoryPanelShown();
            };

    manager->SetConditions( KICAD_MANAGER_ACTIONS::showLocalHistory, ACTION_CONDITIONS().Check( historyCond ) );

    auto gitCommitPaneCond = [this]( const SELECTION& )
    {
        return GitCommitPaneShown();
    };

    manager->SetConditions( ACTIONS::showGitCommitPane, ACTION_CONDITIONS().Check( gitCommitPaneCond ) );

    auto onlinePaneCond = [this]( const SELECTION& )
    {
        return OnlineProjectsPaneShown();
    };

    manager->SetConditions( KICAD_MANAGER_ACTIONS::onlineProjects,
                            ACTION_CONDITIONS().Check( onlinePaneCond ) );

    // These are just here for text boxes, search boxes, etc. in places such as the standard
    // file dialogs.
    manager->SetConditions( ACTIONS::cut,     ENABLE( SELECTION_CONDITIONS::ShowNever ) );
    manager->SetConditions( ACTIONS::copy,    ENABLE( SELECTION_CONDITIONS::ShowNever ) );
    manager->SetConditions( ACTIONS::paste,   ENABLE( SELECTION_CONDITIONS::ShowNever ) );

#undef ENABLE
}


wxWindow* KICAD_MANAGER_FRAME::GetToolCanvas() const
{
    return m_projectTreePane;
}


APP_SETTINGS_BASE* KICAD_MANAGER_FRAME::config() const
{
    APP_SETTINGS_BASE* ret = PgmTop().PgmSettings();
    wxCHECK( ret, nullptr );
    return ret;
}


KICAD_SETTINGS* KICAD_MANAGER_FRAME::kicadSettings() const
{
    KICAD_SETTINGS* ret = dynamic_cast<KICAD_SETTINGS*>( config() );
    wxCHECK( ret, nullptr );
    return ret;
}


void KICAD_MANAGER_FRAME::PreloadAllLibraries()
{
    CallAfter(
            [&]()
            {
                for( KIWAY::FACE_T face : { KIWAY::FACE_SCH, KIWAY::FACE_PCB } )
                {
                    if( KIFACE* kiface = Kiway().KiFACE( face ) )
                        kiface->PreloadLibraries( &Kiway() );
                }

                Pgm().PreloadDesignBlockLibraries( &Kiway() );
            } );
}


wxString KICAD_MANAGER_FRAME::GetCurrentFileName() const
{
    return GetProjectFileName();
}


const wxString KICAD_MANAGER_FRAME::GetProjectFileName() const
{
    return Pgm().GetSettingsManager().IsProjectOpen() ? Prj().GetProjectFullName()
                                                      : wxString( wxEmptyString );
}


const wxString KICAD_MANAGER_FRAME::SchFileName()
{
   wxFileName   fn( GetProjectFileName() );

   fn.SetExt( FILEEXT::KiCadSchematicFileExtension );
   return fn.GetFullPath();
}


const wxString KICAD_MANAGER_FRAME::SchLegacyFileName()
{
   wxFileName   fn( GetProjectFileName() );

   fn.SetExt( FILEEXT::LegacySchematicFileExtension );
   return fn.GetFullPath();
}


const wxString KICAD_MANAGER_FRAME::PcbFileName()
{
   wxFileName   fn( GetProjectFileName() );

   fn.SetExt( FILEEXT::PcbFileExtension );
   return fn.GetFullPath();
}


const wxString KICAD_MANAGER_FRAME::PcbLegacyFileName()
{
   wxFileName   fn( GetProjectFileName() );

   fn.SetExt( FILEEXT::LegacyPcbFileExtension );
   return fn.GetFullPath();
}


void KICAD_MANAGER_FRAME::ReCreateTreePrj()
{
    m_projectTreePane->ReCreateTreePrj();
}


void KICAD_MANAGER_FRAME::onBackendEvent( const MDW_EVENT& aEvent )
{
    std::shared_ptr<MDW_SOURCE> source = MDW_CLIENT::Get().ProjectSource();
    const wxString              project = source ? source->Info().locator : wxString();

    if( std::optional<MDW_NOTICE> notice = MdwEventNotice( aEvent, project ) )
        Pgm().GetNotificationsManager().CreateOrUpdate( notice->key, notice->title, notice->message );
}


void KICAD_MANAGER_FRAME::onConnectionChanged( const wxString& aProjectPath )
{
    if( aProjectPath != Prj().GetProjectFullName() )
        return;

    MDW_CONNECTION phase = MDW_CLIENT::Get().ProjectConnection( Prj() ).status.phase;

    // A restarted backend reconnects before it settles, so CONNECTING is no outcome yet
    if( phase == MDW_CONNECTION::CONNECTING )
        return;

    bool restarting = m_restartingProject == aProjectPath;
    m_restartingProject = phase == MDW_CONNECTION::BACKEND_RESTARTING ? aProjectPath : wxString();

    NOTIFICATIONS_MANAGER& notices = Pgm().GetNotificationsManager();

    // Restart from the strip reconnects without passing through BACKEND_RESTARTING
    if( phase == MDW_CONNECTION::ONLINE )
        notices.Remove( wxS( "mdw-backend-stopped" ) );

    if( restarting && phase == MDW_CONNECTION::ONLINE )
    {
        notices.CreateOrUpdate( wxS( "mdw-backend-reconnected" ), _( "Design Workspace" ),
                                _( "The workspace backend stopped and has been reconnected." ) );
    }
    else if( restarting && phase == MDW_CONNECTION::BACKEND_STOPPED )
    {
        notices.Remove( wxS( "mdw-backend-reconnected" ) );
        notices.CreateOrUpdate( wxS( "mdw-backend-stopped" ), _( "Design Workspace" ),
                                _( "The workspace backend keeps stopping. Choose Restart to try again." ) );
    }
}


void KICAD_MANAGER_FRAME::UpdateWorkspacePill()
{
    if( !m_workspacePill )
        return;

    bool enabled = Pgm().MdwFrameworkOrNull() != nullptr;

    m_workspacePill->TrackProject( Prj().GetProjectFullName(), enabled,
                                   [this]() -> wxString
                                   {
                                       return GetProjectFileName();
                                   } );

    // Notifications outlive a restart, so none a session raised may stay while integration is off. A restart
    // cut short by turning it off never settles, so a later session's connect must not read as its outcome
    if( !enabled )
    {
        Pgm().GetNotificationsManager().RemoveWithPrefix( wxS( "mdw-" ) );
        m_restartingProject.clear();
    }
}


const SEARCH_STACK& KICAD_MANAGER_FRAME::sys_search()
{
    return PgmTop().SysSearch();
}


wxString KICAD_MANAGER_FRAME::help_name()
{
    return PgmTop().GetHelpFileName();
}


void KICAD_MANAGER_FRAME::OnSize( wxSizeEvent& event )
{
    if( m_auimgr.GetManagedWindow() )
        m_auimgr.Update();

    event.Skip();
}


void KICAD_MANAGER_FRAME::DoWithAcceptedFiles()
{
    // All fileNames are now in m_AcceptedFiles vector.
    // Check if contains a project file name and load project.
    // If not, open files in dedicated app.
    for( const wxFileName& fileName : m_AcceptedFiles )
    {
        wxString ext = fileName.GetExt();

        if( ext == FILEEXT::ProjectFileExtension || ext == FILEEXT::LegacyProjectFileExtension )
        {
            wxString fn = fileName.GetFullPath();
            m_toolManager->RunAction<wxString*>( *m_acceptedExts.at( fileName.GetExt() ), &fn );

            return;
        }
    }

    // Then stock gerber files in gerberFiles and run action for other files.
    wxString gerberFiles;

    // Gerbview editor should be able to open Gerber and drill files
    for( const wxFileName& fileName : m_AcceptedFiles )
    {
        wxString ext = fileName.GetExt();

        if( ext == FILEEXT::GerberJobFileExtension
            || ext == FILEEXT::DrillFileExtension
            || FILEEXT::IsGerberFileExtension( ext ) )
        {
            gerberFiles += wxT( '\"' );
            gerberFiles += fileName.GetFullPath() + wxT( '\"' );
            gerberFiles = gerberFiles.Pad( 1 );
        }
        else
        {
            wxString fn = fileName.GetFullPath();
            m_toolManager->RunAction<wxString*>( *m_acceptedExts.at( fileName.GetExt() ), &fn );
        }
    }

    // Execute Gerbviewer
    if( !gerberFiles.IsEmpty() )
    {
        wxString fullEditorName = FindKicadFile( GERBVIEW_EXE );

        if( wxFileExists( fullEditorName ) )
        {
            wxString command = fullEditorName + " " + gerberFiles;
            m_toolManager->RunAction<wxString*>( *m_acceptedExts.at( FILEEXT::GerberFileExtension ), &command );
        }
    }
}


bool KICAD_MANAGER_FRAME::canCloseWindow( wxCloseEvent& aEvent )
{
    // Shutdown blocks must be determined and vetoed as early as possible, before any jobset prompt
    if( isBlockableSessionEnd() )
    {
        for( size_t i = 0; i < m_notebook->GetPageCount(); i++ )
        {
            PANEL_JOBSET* jobset = dynamic_cast<PANEL_JOBSET*>( m_notebook->GetPage( i ) );

            if( jobset && jobset->GetJobsFile()->GetDirty() )
            {
                KIPLATFORM::APP::SetShutdownBlockReason( this, _( "Jobset changes are unsaved" ) );
                return false;
            }
        }

        if( m_onlinePane && !m_onlinePane->CanClose() )
        {
            KIPLATFORM::APP::SetShutdownBlockReason( this, _( "A project is being downloaded or published" ) );
            return false;
        }

        // Drop the reason a cancelled logoff left behind once its jobset has been saved
        KIPLATFORM::APP::RemoveShutdownBlockReason( this );
    }

    // Quitting mid-download would leave a folder nothing knows to be a copy of the
    // project, and mid-publish a project online with nothing here knowing this folder is
    // its copy.
    if( m_onlinePane && !m_onlinePane->CanClose() )
    {
        wxMessageBox( _( "A project is being downloaded or published.  Wait for it to "
                         "finish, then quit." ),
                      _( "Online Projects" ), wxOK | wxICON_INFORMATION, this );
        return false;
    }

    KICAD_SETTINGS* settings = kicadSettings();
    settings->m_OpenProjects = GetSettingsManager()->GetOpenProjects();

    for( size_t i = 0; i < m_notebook->GetPageCount(); i++ )
    {
        wxWindow* page = m_notebook->GetPage( i );

        if( PANEL_NOTEBOOK_BASE* panel = dynamic_cast<PANEL_NOTEBOOK_BASE*>( page ) )
        {
            if( !panel->GetCanClose() )
                return false;
        }
    }

    // CloseProject will recursively ask all the open editors if they need to save changes.
    // If any of them cancel then we need to cancel closing the KICAD_MANAGER_FRAME.
    if( CloseProject( true ) )
    {
        // The base class takes the infobar off next, and an update's message is often on it at this point.  On macOS
        // that rolls it away in an event loop which does not end while this window is covered by another one, as when
        // Junction is quit from the Dock.
        if( m_infoBar )
            m_infoBar->SetShowHideEffects( wxSHOW_EFFECT_NONE, wxSHOW_EFFECT_NONE );

        // Don't propagate event to frames which have already been closed
        aEvent.StopPropagation();

        return true;
    }
    else
    {
        if( aEvent.CanVeto() )
            aEvent.Veto();

        return false;
    }
}


void KICAD_MANAGER_FRAME::doCloseWindow()
{
#ifdef _WINDOWS_
    // For some obscure reason, on Windows, when killing Kicad from the Windows task manager
    // if a editor frame (schematic, library, board editor or fp editor) is open and has
    // some edition to save, OnCloseWindow is run twice *at the same time*, creating race
    // conditions between OnCloseWindow() code.
    // Therefore I added (JPC) a ugly hack to discard the second call (unwanted) during
    // execution of the first call (only one call is right).
    // Note also if there is no change made in editors, this behavior does not happen.
    static std::atomic<unsigned int> lock_close_event( 0 );

    if( ++lock_close_event > 1 )    // Skip extra calls
    {
        return;
    }
#endif

#ifdef KICAD_UPDATE_CHECK
    // Nothing can cancel the quit any more, every editor is closed and the settings are up to date.  A release that is
    // ready goes in place once this process has ended, which is also after OnPgmExit() has written the settings.  A
    // download that is still running continues at the next start.
    if( m_updateManager )
    {
        m_updateManager->Stop();
        DESKTOP_UPDATE::InstallOnExit( m_updateManager->InstallsByItself(), this );
    }
#endif

    m_projectTreePane->Show( false );
    Pgm().m_Quitting = true;

    Destroy();

#ifdef _WINDOWS_
    lock_close_event = 0;   // Reenable event management
#endif
}


void KICAD_MANAGER_FRAME::SaveOpenJobSetsToLocalSettings( bool aIsExplicitUserSave )
{
    PROJECT_LOCAL_SETTINGS& cfg = Prj().GetLocalSettings();

    if( !aIsExplicitUserSave && !cfg.ShouldAutoSave() )
        return;

    cfg.m_OpenJobSets.clear();

    for( size_t i = 0; i < m_notebook->GetPageCount(); i++ )
    {
        if( PANEL_JOBSET* jobset = dynamic_cast<PANEL_JOBSET*>( m_notebook->GetPage( i ) ) )
        {
            wxFileName jobsetFn( jobset->GetFilePath() );
            jobsetFn.MakeRelativeTo( Prj().GetProjectPath() );
            cfg.m_OpenJobSets.emplace_back( jobsetFn.GetFullPath() );
        }
    }

    cfg.SaveToFile( Prj().GetProjectPath() );
}


void KICAD_MANAGER_FRAME::OnExit( wxCommandEvent& event )
{
    Close( false );
}


bool KICAD_MANAGER_FRAME::CloseProject( bool aSave )
{
    if( !Kiway().PlayersClose( false ) )
        return false;

    // A late reply must not offer, or apply, settings to another project (or a reopen).
    m_syncRequest.reset();

    // Abort any in-progress background load, since the threads depend on the project not changing
    KIFACE* schface = Kiway().KiFACE( KIWAY::FACE_SCH );
    KIFACE* pcbface = Kiway().KiFACE( KIWAY::FACE_PCB );

    // Both preloads share the thread pool, so one waited out alone keeps the other's workers running
    for( bool block : { false, true } )
    {
        for( KIFACE* kiface : { schface, pcbface } )
        {
            if( kiface )
                kiface->CancelPreload( block );
        }
    }

    // Notices name items of the project being closed
    Pgm().GetNotificationsManager().RemoveWithPrefix( wxS( "mdw-" ) );

    // Save the project file for the currently loaded project.
    if( m_active_project )
    {
        SETTINGS_MANAGER& mgr = Pgm().GetSettingsManager();

        if( Prj().GetLocalSettings().ShouldAutoSave() && Prj().GetProjectFile().ShouldAutoSave() )
        {
            mgr.TriggerBackupIfNeeded( NULL_REPORTER::GetInstance() );

            if( aSave )
                mgr.SaveProject();
        }

        // Ensure the Last_Save tag is at HEAD before closing. This handles the case where
        // autosave commits were made after the last explicit save - without this, the next
        // project load would offer to restore the autosave state, which is incorrect after
        // a clean close.
        wxString projPath = Prj().GetProjectPath();

        // Wait for any in-flight autosave so the HEAD check below isn't racing it.
        Kiway().LocalHistory().WaitForPendingSave();

        if( Pgm().GetCommonSettings()->AutosaveUsesLocalHistory()
                && !projPath.IsEmpty() && Kiway().LocalHistory().HistoryExists( projPath ) )
        {
            if( Kiway().LocalHistory().HeadNewerThanLastSave( projPath ) )
            {
                // Tag unconditionally: even on no-op snapshots Last_Save must anchor at HEAD.
                Kiway().LocalHistory().CommitFullProjectSnapshot( projPath, wxS( "Close" ) );
                Kiway().LocalHistory().TagSave( projPath, wxS( "project" ) );
            }
        }

        // The editors clean up autosaves for sheets actually dirtied in their session.
        // Anything still on disk here was deferred by the user in the recovery dialog
        // and must survive so the dialog can offer it again on the next open.

        m_active_project = false;
        // Enforce local history size limit (if enabled) once all pending saves/backups are done.
        if( Pgm().GetCommonSettings()
                && Pgm().GetCommonSettings()->AutosaveUsesLocalHistory() )
        {
            unsigned long long int limit = Pgm().GetCommonSettings()->m_Backup.limit_total_size;

            if( limit > 0 && Kiway().LocalHistory().IsCompacting() )
            {
                Kiway().LocalHistory().EnforceSizeLimitInBackground( Prj().GetProjectPath(), (size_t) limit );
            }
            else if( limit > 0 )
            {
                WX_PROGRESS_REPORTER reporter( this, _( "Local History" ), 3, PR_NO_ABORT );
                Kiway().LocalHistory().EnforceSizeLimit( Prj().GetProjectPath(), (size_t) limit, &reporter );
            }
        }

        // Unregister the project saver before unloading the project to prevent
        // dangling references
        Kiway().LocalHistory().UnregisterSaver( &Prj() );

        // Must run before the unload below, which releases the git session without waiting.
        m_projectTreePane->WaitForGitOperations();

        // A session outliving its project would keep its backend running and its git session stale
        MDW_CLIENT::Get().CloseProject( GetProjectFileName() );

        mgr.UnloadProject( &Prj() );
#ifdef __WXMAC__
        m_localProjectLock.Release();
#endif
    }

    SetStatusText( "" );

    // Traverse pages in reverse order so deleting them doesn't mess up our iterator.
    for( int i = (int) m_notebook->GetPageCount() - 1; i >= 0; i-- )
    {
        wxWindow* page = m_notebook->GetPage( i );

        if( PANEL_NOTEBOOK_BASE* panel = dynamic_cast<PANEL_NOTEBOOK_BASE*>( page ) )
        {
            if( panel->GetProjectTied() )
                m_notebook->DeletePage( i );
        }
    }

    m_projectTreePane->EmptyTreePrj();
    HideTabsIfNeeded();

    if( m_onlinePane )
        m_onlinePane->OnProjectChanged();

    return true;
}


void KICAD_MANAGER_FRAME::OpenJobsFile( const wxFileName& aFileName, bool aCreate, bool aResaveProjectPreferences )
{
    for( size_t i = 0; i < m_notebook->GetPageCount(); i++ )
    {
        if( PANEL_JOBSET* panel = dynamic_cast<PANEL_JOBSET*>( m_notebook->GetPage( i ) ) )
        {
            if( aFileName.GetFullPath() == panel->GetFilePath() )
            {
                m_notebook->SetSelection( i );
                return;
            }
        }
    }

    try
    {
        std::unique_ptr<JOBSET> jobsFile = std::make_unique<JOBSET>( aFileName.GetFullPath().ToStdString() );

        jobsFile->LoadFromFile();

        if( aCreate && !aFileName.FileExists() )
        {
            JOBSET_DESTINATION* dest = jobsFile->AddNewDestination( JOBSET_DESTINATION_T::FOLDER );
            dest->m_outputHandler->SetOutputPath( aFileName.GetName() );
            jobsFile->SaveToFile( wxEmptyString, true );
        }

        PANEL_JOBSET* jobPanel = new PANEL_JOBSET( m_notebook, this, std::move( jobsFile ) );
        jobPanel->SetProjectTied( true );
        jobPanel->SetClosable( true );
        m_notebook->AddPage( jobPanel, aFileName.GetFullName(), true );
        HideTabsIfNeeded();

        if( aResaveProjectPreferences )
            SaveOpenJobSetsToLocalSettings();
    }
    catch( ... )
    {
        DisplayErrorMessage( this, _( "Error opening jobs file" ) );
    }
}


/**
 * Fill project footprint libraries that came down empty from the boards that use them.
 *
 * A project uploaded without its .pretty folders has the footprints only on its boards.  A
 * board is first scanned as text for a footprint of one of the libraries, so the board
 * editor's code is loaded (and the board parsed) only when there is something to write; the
 * next open then finds the library filled and does nothing.
 */
static void rebuildProjectFootprintLibraries( KIWAY& aKiway, const wxString& aProjectPath,
                                              const std::map<wxString, wxString>& aLibraries )
{
    if( aLibraries.empty() )
        return;

    wxArrayString boards;
    wxDir::GetAllFiles( aProjectPath, &boards, wxS( "*.kicad_pcb" ), wxDIR_FILES );

    for( const wxString& board : boards )
    {
        wxFFile file( board, wxS( "rb" ) );

        if( !file.IsOpened() || file.Length() <= 0 || file.Length() > 512 * 1024 * 1024 )
            continue;

        std::string text( static_cast<size_t>( file.Length() ), '\0' );
        text.resize( file.Read( text.data(), text.size() ) );

        bool used = false;

        for( const auto& [nickname, folder] : aLibraries )
        {
            if( text.find( "(footprint \"" + nickname.ToStdString( wxConvUTF8 ) + ":" ) != std::string::npos )
            {
                used = true;
                break;
            }
        }

        if( !used )
            continue;

        KIFACE* kiface = nullptr;

        try
        {
            kiface = aKiway.KiFACE( KIWAY::FACE_PCB );
        }
        catch( const IO_ERROR& )
        {
            return;
        }

        if( !kiface )
            return;

        if( auto rebuild = GetKifaceService<KIFACE_REBUILD_FOOTPRINT_LIBRARIES_SERVICE>( kiface ) )
            rebuild( board, aLibraries );
    }
}


bool KICAD_MANAGER_FRAME::LoadProject( const wxFileName& aProjectFileName )
{
    // The project file should be valid by the time we get here or something has gone wrong.
    if( !aProjectFileName.Exists() )
        return false;

    wxString fullPath = aProjectFileName.GetFullPath();

#ifdef __WXMAC__
    // Junction normally leaves the project's directory free of KiCad lock files.
    // Coordinate our own managers in the local cache, before closing anything here.
    char       resolved[PATH_MAX];
    wxFileName project( realpath( fullPath.fn_str(), resolved ) ? wxString::FromUTF8( resolved ) : fullPath );
    project.SetExt( FILEEXT::ProjectFileExtension );

    if( m_active_project && project.SameAs( wxFileName( GetProjectFileName() ) ) )
        return true;

    const std::string key = picosha2::hash256_hex_string( project.GetFullPath().utf8_string() );
    const wxString    path = PATHS::GetUserCachePath() + wxS( "project-" ) + wxString::FromUTF8( key ) + wxS( ".lock" );

    KIPLATFORM::IO::FILE_LOCK localLock;
    bool                      created;

    if( localLock.Acquire( path, created ) == KIPLATFORM::IO::FILE_LOCK::STATE::BUSY )
    {
        wxMessageBox( wxString::Format( _( "Project '%s' is already open in another Junction window." ),
                                        aProjectFileName.GetFullName() ),
                      _( "Project Already Open" ), wxOK | wxICON_INFORMATION, this );
        return false;
    }
#endif

    // Inspect only; SETTINGS_MANAGER::LoadProject() takes the real lock
    LOCKFILE lockFile = LOCKFILE::Inspect( fullPath );

    bool lockOverrideGranted = false;

    if( !lockFile.Valid() )
    {
        wxString msg;
        msg.Printf( _( "Project '%s' is already open by '%s' at '%s'." ),
                    fullPath,
                    lockFile.GetUsername(),
                    lockFile.GetHostname() );

        if( !AskOverrideLock( this, msg ) )
            return false;  // User clicked Cancel - abort project loading entirely

        lockOverrideGranted = true;
    }

    // Any open KIFACE's must be closed if they are not part of the new project.
    // (We never want a KIWAY_PLAYER open on a KIWAY that isn't in the same project.)
    // User is prompted here to close those KIWAY_PLAYERs:
    if( !CloseProject( true ) )
        return false;

#ifdef __WXMAC__
    m_localProjectLock = std::move( localLock );
    m_emptyExtraWindow = false;
#endif

    m_active_project = true;

    // NB: when loading a legacy project SETTINGS_MANAGER::LoadProject() will convert it to
    // current extension. Be very careful with aProjectFileName vs. Prj().GetProjectPath()
    // from here on out.

    // A copy of an online project downloaded before library folders were created with it:
    // make the empty ones now, before the library tables load and report them missing.
    {
        wxFileName pro( fullPath );
        wxString   linkedServer;

        if( !COLLAB_PROJECT::ReadLocalLink( pro.GetPath(), pro.GetName(), linkedServer ).IsEmpty() )
            rebuildProjectFootprintLibraries( Kiway(), pro.GetPath(),
                                              COLLAB_PROJECT::EnsureLibraryFolders( pro.GetPath() ) );
    }

    // The load overrides the lock in place.  Releasing it here and taking it again there would
    // delete and recreate the lock file, which fails on Windows while another handle is open.
    Pgm().GetSettingsManager().LoadProject( fullPath, true, lockOverrideGranted );

    // Propagate lock override decision to the loaded project
    if( lockOverrideGranted )
        Prj().SetLockOverrideGranted( true );

    LoadWindowState( aProjectFileName.GetFullName() );

    if( aProjectFileName.IsDirWritable() )
        SetMruPath( Prj().GetProjectPath() );

    if( Pgm().GetCommonSettings()->AutosaveUsesLocalHistory()
            && Kiway().LocalHistory().HeadNewerThanLastSave( Prj().GetProjectPath() ) )
    {
        wxString head = Kiway().LocalHistory().GetHeadHash( Prj().GetProjectPath() );

        KICAD_MESSAGE_DIALOG dlg( this, _( "Junction found unsaved changes from your last session that are newer than "
                                           "the saved project files." ),
                                  _( "Recover Unsaved Changes" ), wxYES_NO | wxICON_QUESTION );

        dlg.SetExtendedMessage( _( "This can happen if your previous session ended unexpectedly.\n\n"
                                   "Choose 'Restore' to recover those changes, or 'Discard' to keep the "
                                   "currently saved files." ) );

        dlg.SetYesNoLabels( _( "Restore" ), _( "Discard" ) );

        if( dlg.ShowModal() == wxID_YES )
        {
            // The dialog above is the confirmation, skip RestoreCommit's own prompt.
            if( Kiway().LocalHistory().RestoreCommit( Prj().GetProjectPath(), head, this, false ) )
                reloadProjectSettings();
        }
        else
        {
            // User declined; commit on-disk state and tag unconditionally so Last_Save anchors
            // at HEAD even if no new commit was needed.
            Kiway().LocalHistory().CommitFullProjectSnapshot( Prj().GetProjectPath(), wxS( "Declined restore" ) );
            Kiway().LocalHistory().TagSave( Prj().GetProjectPath(), wxS( "project" ) );
        }
    }

    // Save history & window state to disk now.  Don't wait around for a crash.
    KICAD_SETTINGS* settings = kicadSettings();
    SaveSettings( settings );
    settings->SaveToFile( Pgm().GetSettingsManager().GetPathForSettingsFile( settings ) );

    m_projectTreePane->ReCreateTreePrj();
    m_historyPane->RefreshHistory( Prj().GetProjectPath() );

    if( GitCommitPaneShown() )
        m_gitCommitPane->RefreshFileList();

    if( m_onlinePane )
        m_onlinePane->OnProjectChanged();

    for( const wxString& jobset : Prj().GetLocalSettings().m_OpenJobSets )
    {
        wxFileName jobsetFn( jobset );
        jobsetFn.MakeAbsolute( Prj().GetProjectPath() );

        if( jobsetFn.Exists() )
            OpenJobsFile( jobsetFn.GetFullPath(), false, false );
    }

    // Always start with the apps page
    m_notebook->SetSelection( 0 );

    // Rebuild the list of watched paths.
    // however this is possible only when the main loop event handler is running,
    // so we use it to run the rebuild function.
    wxCommandEvent cmd( wxEVT_COMMAND_MENU_SELECTED, ID_INIT_WATCHED_PATHS );

    wxPostEvent( this, cmd );

    PrintPrjInfo();

    KIPLATFORM::APP::RegisterApplicationRestart( aProjectFileName.GetFullPath() );
    m_openSavedWindows = true;

    KIPLATFORM::ENV::AddToRecentDocs( aProjectFileName.GetFullPath() );

    // Now that we have a new project, trigger a library preload, which will load in any
    // project-specific symbol and footprint libraries into the manager
    PreloadAllLibraries();
    return true;
}


void KICAD_MANAGER_FRAME::CreateNewProject( const wxFileName& aProjectFileName, bool aCreateStubFiles )
{
    wxCHECK_RET( aProjectFileName.DirExists() && aProjectFileName.IsDirWritable(),
                 "Project folder must exist and be writable to create a new project." );

    // If the project is legacy, convert it
    if( !aProjectFileName.FileExists() )
    {
        wxFileName legacyPro( aProjectFileName );
        legacyPro.SetExt( FILEEXT::LegacyProjectFileExtension );

        if( legacyPro.FileExists() )
        {
            GetSettingsManager()->LoadProject( legacyPro.GetFullPath() );
            GetSettingsManager()->SaveProject();

            wxRemoveFile( legacyPro.GetFullPath() );
        }
        else
        {
            // Copy template project file from template folder.
            wxString srcFileName = sys_search().FindValidPath( "kicad.kicad_pro" );

            wxFileName destFileName( aProjectFileName );
            destFileName.SetExt( FILEEXT::ProjectFileExtension );

            // Without the template, the full write below creates the file from defaults
            if( wxFileName::FileExists( srcFileName ) && !wxCopyFile( srcFileName, destFileName.GetFullPath() ) )
                wxRemoveFile( destFileName.GetFullPath() );
        }
    }

    // Nothing else writes a project file until a real change, so a new one is written in full now.
    // A slot already loaded holds another project's settings, which must not land in the new file
    wxFileName projectFn( aProjectFileName );
    projectFn.SetExt( FILEEXT::ProjectFileExtension );
    projectFn.MakeAbsolute();

    if( !GetSettingsManager()->GetProject( projectFn.GetFullPath() ) )
    {
        SCRATCH_PROJECT scratch( *GetSettingsManager(), projectFn.GetFullPath() );

        if( scratch.IsValid() )
            scratch.GetProject()->GetProjectFile().SaveToFile( projectFn.GetPath(), true );
    }

    // Create a "stub" for a schematic root sheet and a board if requested.
    // It will avoid messages from the schematic editor or the board editor to create a new file
    // And forces the user to create main files under the right name for the project manager
    if( aCreateStubFiles )
    {
        wxFileName fn( aProjectFileName.GetFullPath() );
        fn.SetExt( FILEEXT::KiCadSchematicFileExtension );

        // If a <project>.kicad_sch file does not exist, create a "stub" file ( minimal schematic
        // file ).
        if( !fn.FileExists() )
        {
            wxFFile file( fn.GetFullPath(), "wb" );

            if( file.IsOpened() )
            {
                file.Write( wxString::Format( "(kicad_sch\n"
                                              "\t(version %d)\n"
                                              "\t(generator \"eeschema\")\n"
                                              "\t(generator_version \"%s\")\n"
                                              "\t(uuid %s)\n"
                                              "\t(paper \"A4\")\n"
                                              "\t(lib_symbols)\n"
                                              "\t(sheet_instances\n"
                                              "\t\t(path \"/\"\n"
                                              "\t\t\t(page \"1\")\n"
                                              "\t\t)\n"
                                              "\t)\n"
                                              "\t(embedded_fonts no)\n"
                                              ")",
                                              SEXPR_SCHEMATIC_FILE_VERSION,
                                              GetMajorMinorVersion(),
                                              KIID().AsString() ) );
            }

            // wxFFile dtor will close the file
        }

        // If a <project>.kicad_pcb or <project>.brd file does not exist,
        // create a .kicad_pcb "stub" file
        fn.SetExt( FILEEXT::KiCadPcbFileExtension );
        wxFileName leg_fn( fn );
        leg_fn.SetExt( FILEEXT::LegacyPcbFileExtension );

        if( !fn.FileExists() && !leg_fn.FileExists() )
        {
            wxFFile file( fn.GetFullPath(), "wb" );

            if( file.IsOpened() )
            {
                // Create a small dummy file as a stub for pcbnew:
                file.Write( wxString::Format( "(kicad_pcb (version %d) (generator \"pcbnew\") (generator_version \"%s\")\n)",
                                              SEXPR_BOARD_FILE_VERSION, GetMajorMinorVersion() ) );
            }

            // wxFFile dtor will close the file
        }
    }

    // Save history & window state to disk now.  Don't wait around for a crash.
    KICAD_SETTINGS* settings = kicadSettings();
    SaveSettings( settings );
    settings->SaveToFile( Pgm().GetSettingsManager().GetPathForSettingsFile( settings ) );

    m_openSavedWindows = true;
}


void KICAD_MANAGER_FRAME::OnCompareProjectBranches( wxCommandEvent& event )
{
    std::shared_ptr<KIGIT_COMMON> gitCommon = Prj().GetGitCommon();
    git_repository*               repo = gitCommon->GetRepo();

    if( !repo )
    {
        wxMessageBox( _( "Compare Project Branches requires a project that is "
                         "tracked by git." ),
                      _( "Compare Branches" ),
                      wxOK | wxICON_INFORMATION, this );
        return;
    }

    std::vector<wxString> refs;

    // libgit2 is not safe for concurrent use of one repository, so read the refs under the git
    // action lock. If a background operation holds it, fall back to HEAD.
    if( KIGIT::ACTION_LOCK lock = gitCommon->TryLockActionLocal(); lock.owns_lock() )
        refs = KIGIT::CompareBranchRefs( repo );

    if( refs.empty() )
        refs.push_back( wxS( "HEAD" ) );

    DIALOG_GIT_MR_REVIEW dlg( this, gitCommon.get(), refs );
    dlg.ShowModal();
}


void KICAD_MANAGER_FRAME::OnOpenFileInTextEditor( wxCommandEvent& event )
{
    // show all files in file dialog (in Kicad all files are editable texts):
    wxString wildcard = FILEEXT::AllFilesWildcard();

    wxString default_dir = Prj().GetProjectPath();

    wxFileDialog dlg( this, _( "Edit File in Text Editor" ), default_dir,  wxEmptyString, wildcard,
                      wxFD_OPEN );

    KIPLATFORM::UI::AllowNetworkFileSystems( &dlg );

    if( dlg.ShowModal() == wxID_CANCEL )
        return;

    wxString filename = dlg.GetPath();

    if( !dlg.GetPath().IsEmpty() && !Pgm().GetTextEditor().IsEmpty() )
        m_toolManager->RunAction<wxString*>( KICAD_MANAGER_ACTIONS::openTextEditor, &filename );
}


void KICAD_MANAGER_FRAME::OnEditAdvancedCfg( wxCommandEvent& WXUNUSED( event ) )
{
    DIALOG_EDIT_CFG dlg( this );
    dlg.ShowModal();
}


/// What Preferences > Download Standard Libraries shows while the download runs in the
/// background: how far it is, with a way to try a failed connection at once and to stop.
class STDLIBS_STATUS_DIALOG : public wxDialog
{
public:
    STDLIBS_STATUS_DIALOG( wxWindow* aParent, std::shared_ptr<STDLIBS_DOWNLOAD_STATE> aState ) :
            wxDialog( aParent, wxID_ANY, _( "Standard Libraries" ) ),
            m_state( std::move( aState ) ),
            m_timer( this )
    {
        wxBoxSizer* sizer = new wxBoxSizer( wxVERTICAL );

        m_message = new wxStaticText( this, wxID_ANY, wxEmptyString, wxDefaultPosition,
                                      wxSize( FromDIP( 460 ), FromDIP( 54 ) ),
                                      wxST_NO_AUTORESIZE );
        m_gauge = new wxGauge( this, wxID_ANY, 100, wxDefaultPosition,
                               wxSize( FromDIP( 460 ), -1 ) );

        wxStaticText* hint = new wxStaticText( this, wxID_ANY,
                _( "The download runs in the background. You can close this window and keep "
                   "working; the progress is also shown in the status bar." ) );
        hint->Wrap( FromDIP( 460 ) );

        wxBoxSizer* buttons = new wxBoxSizer( wxHORIZONTAL );

        m_retry = new wxButton( this, wxID_RETRY, _( "Try Now" ) );
        m_stop = new wxButton( this, wxID_STOP, _( "Stop Download" ) );
        wxButton* close = new wxButton( this, wxID_CANCEL, _( "Close" ) );
        buttons->Add( m_stop, 0 );
        buttons->AddStretchSpacer();
        buttons->Add( m_retry, 0, wxRIGHT, FromDIP( 8 ) );
        buttons->Add( close, 0 );

        sizer->Add( m_message, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, FromDIP( 12 ) );
        sizer->Add( m_gauge, 0, wxEXPAND | wxALL, FromDIP( 12 ) );
        sizer->Add( hint, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, FromDIP( 12 ) );
        sizer->Add( buttons, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, FromDIP( 12 ) );

        SetSizerAndFit( sizer );
        CentreOnParent();
        close->SetDefault();

        Bind( wxEVT_TIMER, &STDLIBS_STATUS_DIALOG::onTimer, this );
        m_retry->Bind( wxEVT_BUTTON,
                []( wxCommandEvent& )
                {
                    COLLAB_STDLIBS::RetryNow();
                } );
        m_stop->Bind( wxEVT_BUTTON,
                [this]( wxCommandEvent& )
                {
                    // The worker stops at its next step; what was downloaded is kept.
                    m_state->stop = true;
                    m_stop->Disable();
                } );

        refresh();
        m_timer.Start( 200 );
    }

private:
    void refresh()
    {
        wxString message;

        {
            std::lock_guard<std::mutex> lock( m_state->mutex );
            message = wxString( m_state->message.wc_str() );
        }

        if( m_state->stop )
            message = _( "Stopping..." );

        if( message != m_message->GetLabel() )
        {
            m_message->SetLabel( message );
            m_message->Wrap( m_message->GetClientSize().x );
        }

        const int percent = std::clamp( COLLAB_STDLIBS::Percent(), 0, 100 );

        if( percent != m_gauge->GetValue() )
            m_gauge->SetValue( percent );

        // While the download waits to try a failed connection again, Try Now tries at once.
        m_retry->Enable( COLLAB_STDLIBS::Waiting() && !m_state->stop );
    }

    void onTimer( wxTimerEvent& )
    {
        if( m_state->done )
        {
            m_timer.Stop();
            EndModal( wxID_OK );
            return;
        }

        refresh();
    }

    std::shared_ptr<STDLIBS_DOWNLOAD_STATE> m_state;
    wxStaticText*                           m_message = nullptr;
    wxGauge*                                m_gauge = nullptr;
    wxButton*                               m_retry = nullptr;
    wxButton*                               m_stop = nullptr;
    wxTimer                                 m_timer;
};


void KICAD_MANAGER_FRAME::OnDownloadStandardLibraries( wxCommandEvent& WXUNUSED( event ) )
{
    DownloadStandardLibraries( false );
}


void KICAD_MANAGER_FRAME::DownloadStandardLibraries( bool aOffer )
{
    // Already at work in the background: the menu command shows how far it is, a start-up
    // offer has nothing to add.
    if( s_stdlibsDownload || COLLAB_STDLIBS::Running() )
    {
        if( !aOffer && s_stdlibsDownload )
        {
            STDLIBS_STATUS_DIALOG status( this, s_stdlibsDownload );
            status.ShowModal();
        }

        return;
    }

    const bool needed = COLLAB_STDLIBS::Needed();

    // A download that was cut short by closing the program (or by the computer or the network
    // going away) is simply continued; the user already said yes to it.
    const bool continuing = COLLAB_STDLIBS::Interrupted();

    if( continuing )
    {
        // nothing to ask
    }
    else if( aOffer )
    {
        if( !needed || COLLAB_STDLIBS::Declined() )
            return;

        const int found = PATHS::GetStockLibraryVersion();

        wxString what = found > 0
                ? wxString::Format( _( "The only symbol and footprint libraries on this computer "
                                       "are from KiCad %d, in\n%s\n\nJunction uses the KiCad 10 "
                                       "libraries, which are laid out differently and have newer "
                                       "parts. Until they are here, the older ones are used." ),
                                    found, PATHS::GetStockEDALibraryPath() )
                : _( "No symbol or footprint libraries were found on this computer. Projects open "
                     "without them, but there is nothing to place from." );

        wxRichMessageDialog ask( this,
                                 what + wxS( "\n\n" )
                                 + _( "Junction can download the standard KiCad libraries and "
                                      "project templates now (about 60 MB to download, 450 MB on "
                                      "disk). The download runs in the background, so you can "
                                      "keep working; the status bar shows how far it is. If "
                                      "Junction is closed before the download has finished, it "
                                      "continues the next time Junction starts." ),
                                 _( "Standard Libraries" ), wxYES_NO | wxICON_QUESTION );

#ifdef __WXGTK__
        // The generic rich dialog sizes itself to the whole paragraph and clips
        // it at the screen edge. Wrap the translated text in the current font.
        ask.SetMessage( KIUI::WrapText( this, ask.GetMessage(), FromDIP( 480 ) ) );
#endif

        ask.SetYesNoLabels( _( "Download" ), _( "Not Now" ) );
        ask.ShowCheckBox( _( "Do not ask again" ) );

        const int answer = ask.ShowModal();

        if( answer != wxID_YES )
        {
            // Preferences > Download Standard Libraries stays available either way.
            if( ask.IsCheckBoxChecked() )
                COLLAB_STDLIBS::SetDeclined( true );

            return;
        }
    }
    else if( !needed )
    {
        wxFileName own = wxFileName::DirName( PATHS::GetManagedLibrariesPath() );
        wxFileName used = wxFileName::DirName( PATHS::GetStockEDALibraryPath() );

        if( !own.SameAs( used ) )
        {
            wxMessageBox( wxString::Format( _( "The standard libraries are already on this "
                                               "computer, in\n%s\n\nThere is nothing to "
                                               "download." ),
                                            used.GetPath() ),
                          _( "Standard Libraries" ), wxOK | wxICON_INFORMATION, this );
            return;
        }

        wxMessageDialog again( this,
                               _( "Junction downloaded the standard libraries before. Download "
                                  "them again to get the newest parts?" ),
                               _( "Standard Libraries" ), wxYES_NO | wxICON_QUESTION );

        again.SetYesNoLabels( _( "Download" ), _( "Cancel" ) );

        if( again.ShowModal() != wxID_YES )
            return;
    }

    startStandardLibrariesDownload( continuing );
}


void KICAD_MANAGER_FRAME::startStandardLibrariesDownload( bool aContinuing )
{
    if( s_stdlibsDownload || COLLAB_STDLIBS::Running() )
        return;

    // The download never holds the window: it is a background job with its progress in the
    // status bar (of the editors too), and the notifications say when it starts and ends.
    std::shared_ptr<STDLIBS_DOWNLOAD_STATE> state = std::make_shared<STDLIBS_DOWNLOAD_STATE>();

    state->job = Pgm().GetBackgroundJobMonitor().Create( _( "Standard Libraries" ) );
    state->message = aContinuing ? _( "Continuing the download of the standard libraries..." )
                                 : _( "Looking for the libraries..." );
    state->job->m_reporter->Report( state->message );
    s_stdlibsDownload = state;

    // Libraries that are on their way are nothing to warn about.
    Pgm().ClearLibraryLoadMessages();

    Pgm().GetNotificationsManager().CreateOrUpdate(
            STDLIBS_NOTIFICATION,
            _( "Downloading the standard symbols, footprints and templates" ),
            _( "You can keep working. The standard symbols and footprints can be chosen as "
               "soon as the download has finished; the status bar shows what is downloading, "
               "how much of it is here and how long it still takes." ) );

    std::shared_ptr<bool> alive = m_collabAlive;

    std::thread(
            [this, state, alive]()
            {
                wxString error;
                bool     ok = false;

                std::shared_ptr<BACKGROUND_JOB_REPORTER> reporter = state->job->m_reporter;
                auto     shown = std::chrono::steady_clock::now() - std::chrono::seconds( 1 );
                wxString shownMessage;
                int      shownPercent = -1;

                try
                {
                    ok = COLLAB_STDLIBS::Install(
                            [&]( const wxString& aMessage, int aPercent )
                            {
                                {
                                    std::lock_guard<std::mutex> lock( state->mutex );

                                    // wxString shares its buffer between copies: hand over
                                    // a deep one.
                                    state->message = wxString( aMessage.wc_str() );
                                }

                                // The status bar is told a few times a second at most.
                                const auto now = std::chrono::steady_clock::now();

                                if( now - shown >= std::chrono::milliseconds( 250 )
                                    && ( aMessage != shownMessage || aPercent != shownPercent ) )
                                {
                                    shown = now;
                                    shownMessage = wxString( aMessage.wc_str() );
                                    shownPercent = aPercent;

                                    if( aPercent >= 0 )
                                        reporter->SetCurrentProgress( aPercent / 100.0 );

                                    reporter->Report( wxString( aMessage.wc_str() ) );
                                }

                                return !state->stop && !reporter->IsCancelled();
                            },
                            &error );
                }
                catch( ... )
                {
                    error = _( "Downloading the libraries failed." );
                }

                state->done = true;

                if( !wxTheApp || !*alive )
                    return;

                const wxString reason( error.wc_str() );

                wxTheApp->CallAfter(
                        [this, state, alive, ok, reason]()
                        {
                            if( *alive )
                                standardLibrariesDownloadEnded( ok, state->stop, reason );
                        } );
            } )
            .detach();
}


void KICAD_MANAGER_FRAME::standardLibrariesDownloadEnded( bool aOk, bool aStopped,
                                                          const wxString& aError )
{
    if( s_stdlibsDownload )
    {
        Pgm().GetBackgroundJobMonitor().Remove( s_stdlibsDownload->job );
        s_stdlibsDownload.reset();
    }

    NOTIFICATIONS_MANAGER& notifications = Pgm().GetNotificationsManager();

    if( aOk )
    {
        // The libraries are registered and loaded here; open editors are told to read their
        // library lists again, so the parts show up without closing anything.
        COLLAB_STDLIBS::SetDeclined( false );
        COLLAB_STDLIBS::Activate();

        // Warnings about libraries that were not here yet are over; whatever still fails to
        // load is reported again by the reload.
        Pgm().ClearLibraryLoadMessages();
        PreloadAllLibraries();

        notifications.CreateOrUpdate(
                STDLIBS_NOTIFICATION, _( "Standard libraries are ready" ),
                _( "The standard symbols, footprints and project templates are on this "
                   "computer and can be used now." ) );
    }
    else if( aStopped )
    {
        // Stopped by the user: nothing continues by itself, and what was downloaded stays for
        // Preferences > Download Standard Libraries.
        notifications.Remove( STDLIBS_NOTIFICATION );
    }
    else
    {
        // Not a connection problem (those are tried again without end): say why.  What was
        // downloaded is kept, and the next start continues from it.
        notifications.CreateOrUpdate(
                STDLIBS_NOTIFICATION, _( "Standard libraries could not be downloaded" ),
                aError + wxS( " " )
                        + _( "What was downloaded so far is kept. Preferences > Download "
                             "Standard Libraries tries again." ) );
    }
}


void KICAD_MANAGER_FRAME::RefreshProjectTree()
{
    m_projectTreePane->ReCreateTreePrj();
}


void KICAD_MANAGER_FRAME::ShowChangedLanguage()
{
    // call my base class
    EDA_BASE_FRAME::ShowChangedLanguage();

    // tooltips in toolbars
    RecreateToolbars();
    m_launcher->CreateLaunchers();

    // update captions
    int pageId = m_notebook->FindPage( m_launcher );

    if( pageId != wxNOT_FOUND )
        m_notebook->SetPageText( pageId, EDITORS_CAPTION );

    m_auimgr.GetPane( m_projectTreePane ).Caption( PROJECT_FILES_CAPTION );
    m_auimgr.Update();

    m_projectTreePane->FileWatcherReset();

    PrintPrjInfo();

    if( m_updateManager )
        m_updateManager->RefreshBar();
}


void KICAD_MANAGER_FRAME::CommonSettingsChanged( int aFlags )
{
    EDA_BASE_FRAME::CommonSettingsChanged( aFlags );

    if( m_updateManager )
        m_updateManager->SettingsChanged();

    if( m_pcm && ( aFlags & ENVVARS_CHANGED ) )
        m_pcm->ReadEnvVar();

    COMMON_SETTINGS* settings = Pgm().GetCommonSettings();

    if( m_lastToolbarIconSize == 0
        || m_lastToolbarIconSize != settings->m_Appearance.toolbar_icon_size )
    {
        onToolbarSizeChanged();
        m_lastToolbarIconSize = settings->m_Appearance.toolbar_icon_size;
    }

    m_projectTreePane->ReCreateTreePrj();

    // The tree rebuild above does not reach the panel.
    if( m_gitCommitPane )
    {
        m_gitCommitPane->RefreshFileList();
        m_gitCommitPane->ReloadAdvancedWindow();
    }

    UpdateWorkspacePill();
}


void KICAD_MANAGER_FRAME::ProjectChanged()
{
    wxString file = GetProjectFileName();

    // empty file string means no project loaded
    if( !Prj().IsNullProject() &&
        Prj().GetProjectLock() == nullptr )
    {
        LOCKFILE lockFile( file );

        if( !lockFile.Valid() )
        {
            wxString msg;
            msg.Printf( _( "Project '%s' is already open by '%s' at '%s'." ),
                        file,
                        lockFile.GetUsername(),
                        lockFile.GetHostname() );

            if( AskOverrideLock( this, msg ) )
            {
                lockFile.OverrideLock();
            }
        }

        Prj().SetReadOnly( !lockFile.Valid() || Prj().GetProjectFile().IsReadOnly() );
        Prj().SetProjectLock( new LOCKFILE( std::move( lockFile ) ) );
    }

    wxString title;

    if( !file.IsEmpty() )
    {
        wxFileName fn( file );

        title = fn.GetName();

        if( Prj().IsReadOnly() )
            title += wxS( " " ) + _( "[Read Only]" );
    }
    else
    {
        title = _( "[no project loaded]" );
    }

    if( ADVANCED_CFG::GetCfg().m_HideVersionFromTitle )
        title += wxT( " \u2014 " ) + wxString( KICAD_COLLAB_PRODUCT_NAME );
    else
        title += wxT( " \u2014 " ) + wxString( KICAD_COLLAB_PRODUCT_NAME " " )
                 + KICAD_COLLAB_PRODUCT_VERSION;

    SetTitle( title );

    // Register project file saver. Ensures project file participates in
    // autosave history commits without affecting dirty state.
    Kiway().LocalHistory().RegisterProjectSaver( &Prj() );

    UpdateWorkspacePill();
}


void KICAD_MANAGER_FRAME::LoadSettings( APP_SETTINGS_BASE* aCfg )
{
    EDA_BASE_FRAME::LoadSettings( aCfg );

    auto settings = dynamic_cast<KICAD_SETTINGS*>( aCfg );

    wxCHECK( settings, /*void*/ );

    m_leftWinWidth = settings->m_LeftWinWidth;
    m_showHistoryPanel = settings->m_ShowHistoryPanel;
    m_showGitCommitPanel = settings->m_ShowGitCommitPanel;
    m_showOnlinePanel = settings->m_ShowOnlinePanel;
}


void KICAD_MANAGER_FRAME::SaveSettings( APP_SETTINGS_BASE* aCfg )
{
    EDA_BASE_FRAME::SaveSettings( aCfg );

    KICAD_SETTINGS* settings = dynamic_cast<KICAD_SETTINGS*>( aCfg );

    wxCHECK( settings, /*void*/ );

    settings->m_LeftWinWidth = m_projectTreePane->GetSize().x;
    settings->m_ShowHistoryPanel = m_historyPane && m_auimgr.GetPane( m_historyPane ).IsShown();
    settings->m_ShowGitCommitPanel = GitCommitPaneShown();
    settings->m_ShowOnlinePanel = OnlineProjectsPaneShown();

    if( !m_isClosing )
        settings->m_OpenProjects = GetSettingsManager()->GetOpenProjects();

#ifdef __WXMAC__
    // Closing a spare window mustn't clear the project another window saved for next time.
    if( m_emptyExtraWindow )
    {
        KICAD_SETTINGS latest;
        wxFileName     file( GetSettingsManager()->GetPathForSettingsFile( settings ), settings->GetFullFilename() );

        // A second window can close before the first has saved any settings.
        // This optional read must not open a modal error while quitting, even
        // if the other process replaces the file between the check and open.
        wxLogNull quiet;

        if( file.FileExists() && latest.LoadFromRawFile( file.GetFullPath() ) )
            settings->m_OpenProjects = latest.m_OpenProjects;
    }
#endif
}


void KICAD_MANAGER_FRAME::PrintPrjInfo()
{
    wxString status = wxString::Format( _( "Project: %s" ), Prj().GetProjectFullName() );
    SetStatusText( status, 0 );
}


bool KICAD_MANAGER_FRAME::IsProjectActive()
{
    return m_active_project;
}


void KICAD_MANAGER_FRAME::startUpdateChecks()
{
    // The launch tests' smoke test must neither download a release nor change the copy it tests
    if( wxGetEnv( wxS( "JX_SMOKE_TEST" ), nullptr ) )
        return;

#ifdef KICAD_UPDATE_CHECK
    m_updateManager = std::make_unique<UPDATE_MANAGER>( this, m_infoBar );
    m_updateManager->Start();
#endif

    // a newer engine bundle (checks, fills) when junctioneda.com has one; see common/engine_host
    ENGINE_UPDATER::CheckInBackground();
}


void KICAD_MANAGER_FRAME::CheckForUpdates()
{
    if( m_updateManager )
        m_updateManager->CheckByHand();
}


void KICAD_MANAGER_FRAME::OnIdle( wxIdleEvent& aEvent )
{
    // The window is on screen, so the start wizard has asked about updates and there is an infobar to answer on.  This
    // does not wait for a project: many people never open one here.
    if( !m_updateChecksStarted && !m_isClosing && IsShown() )
    {
        m_updateChecksStarted = true;
        startUpdateChecks();
    }

    /**
     * We start loading the saved previously open windows on idle to avoid locking up the GUI
     * earlier in project loading. This gives us the visual effect of a opened KiCad project but
     * with a "busy" progress reporter
     */
    if( !m_openSavedWindows )
        return;

    m_openSavedWindows = false;

    if( Pgm().GetCommonSettings()->m_Session.remember_open_files )
    {
        int previousOpenCount = std::count_if( Prj().GetLocalSettings().m_files.begin(),
                                               Prj().GetLocalSettings().m_files.end(),
                [&]( const PROJECT_FILE_STATE& f )
                {
                    return !f.fileName.EndsWith( FILEEXT::ProjectFileExtension ) && f.open;
                } );

        if( previousOpenCount > 0 )
        {
            APP_PROGRESS_DIALOG progressReporter( _( "Restoring session" ), wxEmptyString, previousOpenCount, this );

            // We don't currently support opening more than one view per file
            std::set<wxString> openedFiles;

            int i = 0;

            for( const PROJECT_FILE_STATE& file : Prj().GetLocalSettings().m_files )
            {
                if( file.open && !openedFiles.count( file.fileName ) )
                {
                    progressReporter.Update( i++, wxString::Format( _( "Restoring '%s'" ), file.fileName ) );

                    openedFiles.insert( file.fileName );
                    wxFileName fn( file.fileName );

                    if( fn.GetExt() == FILEEXT::LegacySchematicFileExtension
                        || fn.GetExt() == FILEEXT::KiCadSchematicFileExtension )
                    {
                        GetToolManager()->RunAction( KICAD_MANAGER_ACTIONS::editSchematic );
                    }
                    else if( fn.GetExt() == FILEEXT::LegacyPcbFileExtension
                             || fn.GetExt() == FILEEXT::KiCadPcbFileExtension )
                    {
                        GetToolManager()->RunAction( KICAD_MANAGER_ACTIONS::editPCB );
                    }
                }

                wxYield();
            }
        }
    }

    // clear file states regardless if we opened windows or not due to setting
    Prj().GetLocalSettings().ClearFileState();

    // After restore from history, mark open editors as dirty so user is prompted to save
    if( m_restoredFromHistory )
    {
        m_restoredFromHistory = false;

        // Mark schematic editor as dirty if open
        if( KIWAY_PLAYER* schFrame = Kiway().Player( FRAME_SCH, false ) )
            schFrame->OnModify();

        // Mark PCB editor as dirty if open
        if( KIWAY_PLAYER* pcbFrame = Kiway().Player( FRAME_PCB_EDITOR, false ) )
            pcbFrame->OnModify();
    }

    KICAD_SETTINGS* settings = kicadSettings();

    if( KIPLATFORM::POLICY::GetPolicyBool( POLICY_KEY_PCM ) != KIPLATFORM::POLICY::PBOOL::DISABLED
        && settings->m_PcmUpdateCheck )
    {
        if( !m_pcm )
            CreatePCM();

        m_pcm->RunBackgroundUpdate();
    }

    // This little diddy is needed to get the window put into the Mac dock icon's context menu.
    Raise();
}


void KICAD_MANAGER_FRAME::SetPcmButton( BITMAP_BUTTON* aButton )
{
    m_pcmButton = aButton;

    updatePcmButtonBadge();
}


void KICAD_MANAGER_FRAME::updatePcmButtonBadge()
{
    if( m_pcmButton )
    {
        if( m_pcmUpdateCount > 0 )
        {
            m_pcmButton->SetShowBadge( true );
            m_pcmButton->SetBadgeText( wxString::Format( "%d", m_pcmUpdateCount ) );
        }
        else
        {
            m_pcmButton->SetShowBadge( false );
        }

        m_pcmButton->Refresh();
    }
}


void KICAD_MANAGER_FRAME::onToolbarSizeChanged()
{
    // No idea why, but the same mechanism used in EDA_DRAW_FRAME doesn't work here
    // the only thing that seems to work is to blow it all up and start from scratch.
    m_auimgr.DetachPane( m_tbLeft );
    delete m_tbLeft;
    m_tbLeft = nullptr;
    RecreateToolbars();
    m_auimgr.AddPane( m_tbLeft, EDA_PANE().HToolbar().Name( "TopMainToolbar" ).Left().Layer( 2 ) );

    m_auimgr.Update();
}


void KICAD_MANAGER_FRAME::ToggleLocalHistory()
{
    wxAuiPaneInfo& pane = m_auimgr.GetPane( m_historyPane );
    bool show = !pane.IsShown();
    pane.Show( show );

    if( show )
        m_historyPane->RefreshHistory( Prj().GetProjectPath() );

    m_auimgr.Update();
}


void KICAD_MANAGER_FRAME::reloadProjectSettings()
{
    // Editors take the project settings from memory, which still hold what the restore replaced
    Prj().GetProjectFile().LoadFromFile( Prj().GetProjectPath() );
    Prj().GetLocalSettings().LoadFromFile( Prj().GetProjectPath() );
}


void KICAD_MANAGER_FRAME::RestoreCommitFromHistory( const wxString& aHash )
{
    if( !Kiway().PlayersClose( true ) )
        return;

    if( Kiway().LocalHistory().RestoreCommit( Prj().GetProjectPath(), aHash, this ) )
    {
        m_restoredFromHistory = true;  // Mark editors dirty when they reopen
        reloadProjectSettings();
    }

    m_projectTreePane->ReCreateTreePrj();
    m_openSavedWindows = true;
    m_historyPane->RefreshHistory( Prj().GetProjectPath() );
}


bool KICAD_MANAGER_FRAME::HistoryPanelShown()
{
    return m_historyPane && m_auimgr.GetPane( m_historyPane ).IsShown();
}


void KICAD_MANAGER_FRAME::HandleCollabJoinLink( const wxString& aLinkOrToken )
{
    Raise();

    if( !m_onlinePane )
        return;

    if( !OnlineProjectsPaneShown() )
    {
        m_auimgr.GetPane( m_onlinePane ).Show();
        m_auimgr.Update();
    }

    // "Open in Junction" on the web already said what to do; a pasted link still asks.
    m_onlinePane->JoinWithLink( aLinkOrToken, !aLinkOrToken.IsEmpty() );
}


void KICAD_MANAGER_FRAME::ToggleOnlineProjectsPane()
{
    if( !m_onlinePane )
        return;

    wxAuiPaneInfo& pane = m_auimgr.GetPane( m_onlinePane );
    bool           show = !pane.IsShown();

    pane.Show( show );
    m_auimgr.Update();

    if( show )
    {
        m_onlinePane->RefreshIfStale();
        m_onlinePane->FocusSearch();
    }
}


bool KICAD_MANAGER_FRAME::OnlineProjectsPaneShown()
{
    return m_onlinePane && m_auimgr.GetPane( m_onlinePane ).IsShown();
}


void KICAD_MANAGER_FRAME::ShowOnlineProjectsPane()
{
    if( !OnlineProjectsPaneShown() )
        ToggleOnlineProjectsPane();
    else if( m_onlinePane )
        m_onlinePane->FocusSearch();
}


void KICAD_MANAGER_FRAME::SignInToCollab()
{
    wxString server = COLLAB_SESSION::ServerUrl();

    if( !COLLAB_AUTH::StoredToken( server ).IsEmpty() )
    {
        wxString who = m_collabLogin.IsEmpty() ? _( "the collaboration server" )
                                                : wxString::Format( _( "collaboration as %s" ),
                                                                    m_collabLogin );

        if( wxMessageBox( wxString::Format( _( "You are signed in to %s.\n\n"
                                               "Sign out on this computer?" ),
                                            who ),
                          _( "Collaboration Sign-In" ), wxYES_NO | wxICON_QUESTION, this )
            == wxYES )
        {
            COLLAB_AUTH::ForgetToken( server );
            m_collabSignedIn = false;
            m_collabLogin.clear();

            if( m_onlinePane )
                m_onlinePane->RefreshList();
            wxMessageBox( _( "Signed out." ), _( "Collaboration Sign-In" ),
                          wxOK | wxICON_INFORMATION, this );
        }

        return;
    }

    wxString error;

    bool started = m_collabAuth.SignIn( server,
            [this]( bool aSuccess, const wxString& aTokenOrError )
            {
                if( aSuccess )
                {
                    RefreshCollabIdentity();

                    if( m_onlinePane )
                        m_onlinePane->RefreshList();

                    wxMessageBox( _( "Signed in to the collaboration server." ),
                                  _( "Collaboration Sign-In" ), wxOK | wxICON_INFORMATION, this );
                }
                else
                    wxMessageBox( aTokenOrError, _( "Collaboration Sign-In" ),
                                  wxOK | wxICON_ERROR, this );
            },
            error );

    if( !started )
        wxMessageBox( error, _( "Collaboration Sign-In" ), wxOK | wxICON_ERROR, this );
    else
        wxMessageBox( _( "Continue signing in in your web browser." ),
                      _( "Collaboration Sign-In" ), wxOK | wxICON_INFORMATION, this );
}


void KICAD_MANAGER_FRAME::PublishProjectOnline()
{
    if( Prj().IsNullProject() )
    {
        wxMessageBox( _( "Open a project first." ), _( "Publish Project Online" ),
                      wxOK | wxICON_INFORMATION, this );
        return;
    }

    wxString projectPath = Prj().GetProjectPath();
    wxString projectName = Prj().GetProjectName();
    wxString proFile = Prj().GetProjectFullName();
    wxString server = COLLAB_SESSION::ServerUrl();
    wxString linkedServer;

    if( !COLLAB_PROJECT::ReadLocalLink( projectPath, projectName, linkedServer ).IsEmpty() )
    {
        wxMessageBox( _( "This project is already synced with an online project.\n\n"
                         "Use Sync Settings in the Online Projects pane to change "
                         "that." ),
                      _( "Publish Project Online" ), wxOK | wxICON_INFORMATION, this );
        return;
    }

    auto publish = [this, projectPath, projectName, proFile, server]( const wxString& aToken )
    {
        if( m_collabPublishing || Prj().GetProjectFullName() != proFile
            || COLLAB_PROJECT::IsLinked( projectPath, projectName ) )
        {
            return;
        }

        m_collabPublishing = true;
        SetStatusText( wxString::Format( _( "Publishing '%s'..." ), projectName ) );

        // Zipping and uploading happen off the UI thread: the window stays usable however
        // big the project is and however slow (or absent) the server.
        COLLAB_PROJECT::CreateAndShareAsync( this, server, aToken, projectPath, projectName,
                [this, proFile, server, aToken](
                        std::optional<nlohmann::json> project, const wxString& url,
                        const wxString& error )
                {
        m_collabPublishing = false;
        SetStatusText( wxEmptyString );

        if( !project )
        {
            wxMessageBox( error, _( "Publish Project Online" ), wxOK | wxICON_ERROR, this );
            return;
        }

        // This folder is the project's local copy from now on: the editors
        // auto-join the live session and "Open" from the online list comes
        // back here instead of downloading a second copy.
        wxString projectId = wxString::FromUTF8( project->value( "projectId", "" ) );
        if( COLLAB_AUTH::StoredToken( server ) != aToken
            || !COLLAB_PROJECT::BindProject( proFile, server, *project,
                                              COLLAB_PROJECT::LINK_REASON::PUBLISH ) )
        {
            wxMessageBox( _( "Published, but the local copy could not be linked. Open the "
                             "board from Online Projects." ),
                          _( "Publish Project Online" ), wxOK | wxICON_WARNING, this );
            return;
        }

        COLLAB_PROJECT::RecordLocalCopy( projectId, proFile );

        if( m_onlinePane )
        {
            m_onlinePane->OnProjectChanged();
            m_onlinePane->RefreshList();
        }

        if( wxTheClipboard->Open() )
        {
            wxTheClipboard->SetData( new wxTextDataObject( url ) );
            wxTheClipboard->Close();
        }

        wxMessageBox( wxString::Format( _( "Project published.  Share link copied to the "
                                           "clipboard:\n%s\n\nOpen the schematic or board "
                                           "editor to start the live session." ),
                                        url ),
                      _( "Publish Project Online" ), wxOK | wxICON_INFORMATION, this );
                } );
    };

    wxString token = COLLAB_AUTH::StoredToken( server );

    if( !token.IsEmpty() )
    {
        publish( token );
        return;
    }

    wxString error;

    bool started = m_collabAuth.SignIn(
            server,
            [this, publish]( bool aSuccess, const wxString& aTokenOrError )
            {
                if( aSuccess )
                {
                    RefreshCollabIdentity();
                    publish( aTokenOrError );
                }
                else
                    wxMessageBox( aTokenOrError, _( "Publish Project Online" ),
                                  wxOK | wxICON_ERROR, this );
            },
            error );

    if( !started )
    {
        wxMessageBox( error, _( "Publish Project Online" ), wxOK | wxICON_ERROR, this );
    }
    else
    {
        wxMessageBox( _( "Continue signing in in your web browser; the project is published "
                         "as soon as you are signed in." ),
                      _( "Publish Project Online" ), wxOK | wxICON_INFORMATION, this );
    }
}


struct KICAD_MANAGER_FRAME::SYNC_REQUEST
{
    explicit SYNC_REQUEST( const wxString& aFile ) : link( aFile ) {}

    bool Current( const wxString& aFile ) const
    {
        return link.Matches( aFile ) && COLLAB_AUTH::StoredToken( link.server ) == token;
    }

    COLLAB_PROJECT::LINK_SNAPSHOT link;
    wxString                      token;
    wxString                      onlineName;
    wxString                      role;
    bool                          owner = false;
    bool                          available = false;
};


void KICAD_MANAGER_FRAME::ShowCollabSyncDialog()
{
    if( Prj().IsNullProject() )
    {
        wxMessageBox( _( "Open a project first." ), _( "Online Sync" ),
                      wxOK | wxICON_INFORMATION, this );
        return;
    }

    if( m_syncRequest )
        return;

    auto request = std::make_shared<SYNC_REQUEST>( Prj().GetProjectFullName() );

    if( request->link.projectId.empty() )
    {
        if( wxMessageBox( _( "This project is local only.\n\nPublish it online to "
                             "collaborate on it?" ),
                          _( "Online Sync" ), wxYES_NO | wxICON_QUESTION, this )
            == wxYES )
        {
            PublishProjectOnline();
        }

        return;
    }

    request->token = COLLAB_AUTH::StoredToken( request->link.server );

    if( request->token.empty() )
    {
        showSyncChoices( request );
        return;
    }

    m_syncRequest = request;
    SetStatusText( _( "Checking the online project..." ) );

    COLLAB_PROJECT::RunAsync( this,
            [request, url = request->link.server.utf8_string(),
             id = request->link.projectId.utf8_string(), bearer = request->token.utf8_string()]()
            {
                wxString server = wxString::FromUTF8( url );
                wxString token = wxString::FromUTF8( bearer );
                auto project = COLLAB_REST::GetProject( server, token, wxString::FromUTF8( id ) );

                if( !project || project->value( "projectId", "" ) != id )
                    return false;

                request->onlineName = wxString::FromUTF8( project->value( "name", "" ) );
                request->role = wxString::FromUTF8( project->value( "role", "" ) );

                if( project->contains( "isOwner" ) )
                    request->owner = project->at( "isOwner" ).get<bool>();
                else
                {
                    // Older servers did not include isOwner. Never offer a destructive
                    // action if the account's role could not be established.
                    auto me = COLLAB_REST::Me( server, token );

                    if( !me )
                        return false;

                    request->owner = project->value( "ownerId", -1LL ) == me->value( "id", -2LL );
                }

                return true;
            },
            [this, request]( bool aAvailable )
            {
                if( m_syncRequest != request )
                    return;

                m_syncRequest.reset();
                SetStatusText( wxEmptyString );
                request->available = aAvailable;

                if( request->Current( Prj().GetProjectFullName() ) )
                    showSyncChoices( request );
            } );
}


void KICAD_MANAGER_FRAME::showSyncChoices( const std::shared_ptr<SYNC_REQUEST>& aRequest )
{
    const wxString& server = aRequest->link.server;
    const wxString& proFile = aRequest->link.proFile;
    const wxString& projectId = aRequest->link.projectId;
    wxString        projectPath = Prj().GetProjectPath();
    wxString        projectName = Prj().GetProjectName();
    bool            signedIn = !aRequest->token.empty();
    bool            owner = aRequest->owner;
    wxString        onlineName = aRequest->onlineName;
    wxString        role = owner ? _( "the owner" ) : aRequest->role;

    if( !aRequest->available )
    {
        onlineName = signedIn ? _( "(unavailable)" ) : _( "(unknown)" );
        role = signedIn ? _( "offline" ) : _( "not signed in" );
    }

    DIALOG_COLLAB_SYNC dlg( this, projectName, onlineName, server, role, owner,
                            aRequest->available, signedIn, projectPath );

    if( dlg.ShowModal() != wxID_OK || !aRequest->Current( Prj().GetProjectFullName() ) )
        return;

    auto editorsOpen = [this]()
    {
        if( Kiway().Player( FRAME_SCH, false ) || Kiway().Player( FRAME_PCB_EDITOR, false ) )
        {
            wxMessageBox( _( "Close the schematic and board editors first." ),
                          _( "Online Sync" ), wxOK | wxICON_INFORMATION, this );
            return true;
        }

        return false;
    };

    switch( dlg.GetChoice() )
    {
    case DIALOG_COLLAB_SYNC::CHOICE::KEEP:
        break;

    case DIALOG_COLLAB_SYNC::CHOICE::UNLINK:
        if( editorsOpen() )
            break;

        if( wxMessageBox( _( "Stop syncing this copy with the online project?\n\n"
                             "The online project stays as it is; this folder becomes a "
                             "plain local project.  Publishing it again later creates a "
                             "new online project." ),
                          _( "Make Project Local" ), wxYES_NO | wxICON_QUESTION, this )
            != wxYES )
        {
            break;
        }

        if( !aRequest->Current( Prj().GetProjectFullName() ) || editorsOpen() )
            return;

        COLLAB_PROJECT::UnlinkLocalProject( projectPath, projectName );
        wxMessageBox( _( "This project is now local only." ), _( "Make Project Local" ),
                      wxOK | wxICON_INFORMATION, this );
        break;

    case DIALOG_COLLAB_SYNC::CHOICE::UNLINK_AND_DROP_ONLINE:
    {
        if( editorsOpen() )
            break;

        if( !signedIn || !aRequest->available )
        {
            wxMessageBox( _( "Sign in and connect to change the online project." ),
                          _( "Online Sync" ), wxOK | wxICON_INFORMATION, this );
            break;
        }

        wxString question =
                owner ? wxString::Format( _( "Delete the online project '%s' for everyone?\n\n"
                                             "Collaborators lose access; the copies on their "
                                             "computers stay.  This folder becomes a plain "
                                             "local project." ),
                                          onlineName )
                      : wxString::Format( _( "Leave the online project '%s'?\n\n"
                                             "You lose access to it (ask the owner for a new "
                                             "link to rejoin).  This folder becomes a plain "
                                             "local project." ),
                                          onlineName );

        if( wxMessageBox( question, _( "Make Project Local" ), wxYES_NO | wxICON_WARNING, this )
            != wxYES )
        {
            break;
        }

        if( !aRequest->Current( Prj().GetProjectFullName() ) || editorsOpen() )
            return;

        m_syncRequest = aRequest;
        SetStatusText( owner ? _( "Deleting the online project..." )
                             : _( "Leaving the online project..." ) );

        COLLAB_PROJECT::RunAsync( this,
                [owner, url = server.utf8_string(), bearer = aRequest->token.utf8_string(),
                 id = projectId.utf8_string()]()
                {
                    wxString host = wxString::FromUTF8( url );
                    wxString token = wxString::FromUTF8( bearer );
                    wxString project = wxString::FromUTF8( id );

                    return owner ? COLLAB_REST::DeleteProject( host, token, project )
                                 : COLLAB_REST::LeaveProject( host, token, project );
                },
                [this, aRequest, owner, projectPath, projectName, editorsOpen]( bool aOk )
                {
                    if( m_syncRequest != aRequest )
                        return;

                    m_syncRequest.reset();
                    SetStatusText( wxEmptyString );

                    if( !aRequest->Current( Prj().GetProjectFullName() ) )
                        return;

                    if( !aOk )
                    {
                        wxMessageBox( owner ? _( "Deleting the online project failed." )
                                            : _( "Leaving the online project failed." ),
                                      _( "Make Project Local" ), wxOK | wxICON_ERROR, this );
                        return;
                    }

                    if( !editorsOpen() )
                    {
                        COLLAB_PROJECT::UnlinkLocalProject( projectPath, projectName );
                        wxMessageBox( owner ? _( "Online project deleted.  This project is now local only." )
                                            : _( "Left the online project.  This project is now local only." ),
                                      _( "Make Project Local" ), wxOK | wxICON_INFORMATION, this );
                    }

                    if( m_onlinePane )
                    {
                        m_onlinePane->OnProjectChanged();
                        m_onlinePane->RefreshList();
                    }
                } );

        return;
    }

    case DIALOG_COLLAB_SYNC::CHOICE::DELETE_LOCAL:
    {
        // Only ever remove a folder that really holds this project.
        if( !wxFileName::FileExists( proFile ) || projectPath.IsEmpty() )
            break;

        if( wxMessageBox( wxString::Format( _( "Delete the local copy?\n\n%s\n\nEverything in "
                                               "that folder is removed.  The online project "
                                               "stays and can be downloaded again from "
                                               "the Online Projects pane." ),
                                            projectPath ),
                          _( "Delete Local Copy" ), wxYES_NO | wxNO_DEFAULT | wxICON_WARNING,
                          this )
            != wxYES )
        {
            break;
        }

        if( !aRequest->Current( Prj().GetProjectFullName() ) || !CloseProject( true ) )
            break;

        COLLAB_PROJECT::ForgetLocalCopy( projectId );

        if( wxFileName::Rmdir( projectPath, wxPATH_RMDIR_RECURSIVE ) )
        {
            wxMessageBox( _( "Local copy deleted." ), _( "Delete Local Copy" ),
                          wxOK | wxICON_INFORMATION, this );
        }
        else
        {
            wxMessageBox( wxString::Format( _( "Some files could not be removed from:\n%s" ),
                                            projectPath ),
                          _( "Delete Local Copy" ), wxOK | wxICON_ERROR, this );
        }

        break;
    }
    }

    // The pane's "this project" card and its list follow whatever was chosen.
    if( m_onlinePane )
    {
        m_onlinePane->OnProjectChanged();
        m_onlinePane->RefreshList();
    }
}


void KICAD_MANAGER_FRAME::RefreshCollabIdentity()
{
    wxString server = COLLAB_SESSION::ServerUrl();
    wxString token = COLLAB_AUTH::StoredToken( server );

    m_collabSignedIn = !token.IsEmpty();

    if( !m_collabSignedIn )
    {
        m_collabLogin.clear();
        return;
    }

    // The login comes from /api/me; fetch it off the UI thread and drop the
    // result if the frame is gone by then.
    std::string           serverStd = server.ToStdString( wxConvUTF8 );
    std::string           tokenStd = token.ToStdString( wxConvUTF8 );
    std::shared_ptr<bool> alive = m_collabAlive;

    COLLAB_SESSION::Get().RunAsync(
            [this, alive, serverStd, tokenStd]()
            {
                std::optional<nlohmann::json> me = COLLAB_REST::Me(
                        wxString::FromUTF8( serverStd ), wxString::FromUTF8( tokenStd ) );
                std::string login = me ? me->value( "login", "" ) : std::string();

                wxTheApp->CallAfter(
                        [this, alive, login]()
                        {
                            if( *alive )
                                m_collabLogin = wxString::FromUTF8( login );
                        } );
            } );
}


void KICAD_MANAGER_FRAME::ToggleGitCommitPane()
{
    wxAuiPaneInfo& pane = m_auimgr.GetPane( m_gitCommitPane );
    bool           show = !pane.IsShown();

    pane.Show( show );

    if( show )
        m_gitCommitPane->RefreshFileList();

    m_auimgr.Update();
}


bool KICAD_MANAGER_FRAME::GitCommitPaneShown()
{
    return m_gitCommitPane && m_auimgr.GetPane( m_gitCommitPane ).IsShown();
}


void KICAD_MANAGER_FRAME::ShowWorkspaceItem( const wxString& aItemId )
{
    if( m_gitCommitPane )
        m_gitCommitPane->ShowWorkspaceItem( aItemId );
}


bool KICAD_MANAGER_FRAME::OpenProjectTreeFile( const wxString& aPath )
{
    TREE_FILE_TYPE type = PROJECT_TREE_PANE::FileType( aPath );

    if( type == TREE_FILE_TYPE::UNKNOWN )
        return false;

    // The tree's root is the open project, whose activation does nothing
    if( type == TREE_FILE_TYPE::LEGACY_PROJECT || type == TREE_FILE_TYPE::JSON_PROJECT )
    {
        if( aPath != GetProjectFileName() )
            LoadProject( aPath );

        return true;
    }

    OpenProjectTreeFile( aPath, type );
    return true;
}


bool KICAD_MANAGER_FRAME::OpenLibraryPart( FRAME_T aEditor, const LIB_ID& aId )
{
    std::string packet = aId.Format().c_str();

    if( aEditor == FRAME_SCH_SYMBOL_EDITOR )
    {
        GetToolManager()->RunAction( KICAD_MANAGER_ACTIONS::editSymbols );
        Kiway().ExpressMail( FRAME_SCH_SYMBOL_EDITOR, MAIL_SCH_EDIT_LIBID, packet );
        return true;
    }

    if( aEditor == FRAME_FOOTPRINT_EDITOR )
    {
        GetToolManager()->RunAction( KICAD_MANAGER_ACTIONS::editFootprints );
        Kiway().ExpressMail( FRAME_FOOTPRINT_EDITOR, MAIL_FP_EDIT_LIBID, packet );
        return true;
    }

    return false;
}


/**
 * Scan a schematic file hierarchy to collect all sheet file paths.
 *
 * This performs a lightweight text scan of schematic files to find sheet references
 * without fully loading the schematic. Used to determine if a file is part of the
 * project hierarchy before deciding how to open it.
 *
 * @param aRootSchematic Full path to the root schematic file
 * @param aSheetFiles Set to populate with all schematic file paths in the hierarchy
 */
static void ScanSchematicHierarchy( const wxString& aRootSchematic,
                                    std::set<wxString>& aSheetFiles )
{
    if( aSheetFiles.count( aRootSchematic ) )
        return;

    aSheetFiles.insert( aRootSchematic );

    wxTextFile file;

    if( !file.Open( aRootSchematic ) )
        return;

    wxFileName rootFn( aRootSchematic );
    wxString   rootDir = rootFn.GetPath();

    // Look for: (property "Sheetfile" "filename.kicad_sch"
    wxRegEx sheetfileRe( "\\(property\\s+\"Sheetfile\"\\s+\"([^\"]+)\"" );

    for( wxString line = file.GetFirstLine(); !file.Eof(); line = file.GetNextLine() )
    {
        if( sheetfileRe.Matches( line ) )
        {
            wxString sheetFile = sheetfileRe.GetMatch( line, 1 );

            // Resolve relative path
            wxFileName sheetFn( sheetFile );

            if( !sheetFn.IsAbsolute() )
                sheetFn.MakeAbsolute( rootDir );

            wxString fullPath = sheetFn.GetFullPath();

            if( wxFileExists( fullPath ) )
                ScanSchematicHierarchy( fullPath, aSheetFiles );
        }
    }
}


void KICAD_MANAGER_FRAME::OpenProjectTreeFile( const wxString& aPath, TREE_FILE_TYPE aType )
{
    wxString      fullFileName = aPath;
    std::string   packet;
    TOOL_MANAGER* toolMgr = GetToolManager();
    KIWAY&        kiway = Kiway();

    switch( aType )
    {
    case TREE_FILE_TYPE::JOBSET_FILE:
        OpenJobsFile( fullFileName );

        break;

    case TREE_FILE_TYPE::LEGACY_SCHEMATIC:
    case TREE_FILE_TYPE::SEXPR_SCHEMATIC:
    {
        wxString rootSchematic = SchFileName();

        if( rootSchematic.IsEmpty() )
            rootSchematic = SchLegacyFileName();

        if( fullFileName == rootSchematic )
        {
            toolMgr->RunAction( KICAD_MANAGER_ACTIONS::editSchematic );
        }
        else
        {
            // Check if this file is part of the project hierarchy by scanning the schematic files
            std::set<wxString> hierarchyFiles;

            if( !rootSchematic.IsEmpty() && wxFileExists( rootSchematic ) )
                ScanSchematicHierarchy( rootSchematic, hierarchyFiles );

            // Flat designs keep every page in its own top-level sheet file
            for( const TOP_LEVEL_SHEET_INFO& info : Prj().GetProjectFile().GetTopLevelSheets() )
            {
                wxFileName topSheet( info.filename );
                topSheet.MakeAbsolute( Prj().GetProjectPath() );

                if( topSheet.FileExists() )
                    ScanSchematicHierarchy( topSheet.GetFullPath(), hierarchyFiles );
            }

            bool isInHierarchy = hierarchyFiles.count( fullFileName ) > 0;

            if( isInHierarchy )
            {
                // Open root schematic and navigate to the target sheet
                KIWAY_PLAYER* schFrame = kiway.Player( FRAME_SCH, false );

                if( !schFrame )
                {
                    // Launch eeschema with the root schematic
                    toolMgr->RunAction( KICAD_MANAGER_ACTIONS::editSchematic );
                    schFrame = kiway.Player( FRAME_SCH, false );
                }

                if( schFrame )
                {
                    packet = fullFileName.ToStdString();
                    kiway.ExpressMail( FRAME_SCH, MAIL_SCH_NAVIGATE_TO_SHEET, packet );
                }
            }
            else
            {
                // Not in hierarchy, open as standalone schematic
                toolMgr->RunAction<wxString*>( KICAD_MANAGER_ACTIONS::editOtherSch, &fullFileName );
            }
        }

        break;
    }

    case TREE_FILE_TYPE::LEGACY_PCB:
    case TREE_FILE_TYPE::SEXPR_PCB:
        // Boards not part of the project are opened in a separate process.
        if( fullFileName == PcbFileName() || fullFileName == PcbLegacyFileName() )
            toolMgr->RunAction( KICAD_MANAGER_ACTIONS::editPCB );
        else
            toolMgr->RunAction<wxString*>( KICAD_MANAGER_ACTIONS::editOtherPCB, &fullFileName );

        break;

    case TREE_FILE_TYPE::GERBER:
    case TREE_FILE_TYPE::GERBER_JOB_FILE:
    case TREE_FILE_TYPE::DRILL:
    case TREE_FILE_TYPE::DRILL_NC:
    case TREE_FILE_TYPE::DRILL_XNC:
        toolMgr->RunAction<wxString*>( KICAD_MANAGER_ACTIONS::viewGerbers, &fullFileName );
        break;

    case TREE_FILE_TYPE::HTML:
        wxLaunchDefaultBrowser( fullFileName );
        break;

    case TREE_FILE_TYPE::PDF:
        OpenPDF( fullFileName );
        break;

    case TREE_FILE_TYPE::NET:
    case TREE_FILE_TYPE::TXT:
    case TREE_FILE_TYPE::MD:
    case TREE_FILE_TYPE::REPORT:
        toolMgr->RunAction<wxString*>( KICAD_MANAGER_ACTIONS::openTextEditor, &fullFileName );
        break;

    case TREE_FILE_TYPE::DRAWING_SHEET:
        toolMgr->RunAction<wxString*>( KICAD_MANAGER_ACTIONS::editDrawingSheet, &fullFileName );
        break;

    case TREE_FILE_TYPE::FOOTPRINT_FILE:
        toolMgr->RunAction( KICAD_MANAGER_ACTIONS::editFootprints );
        packet = fullFileName.ToStdString();
        kiway.ExpressMail( FRAME_FOOTPRINT_EDITOR, MAIL_FP_EDIT, packet );
        break;

    case TREE_FILE_TYPE::SCHEMATIC_LIBFILE:
    case TREE_FILE_TYPE::SEXPR_SYMBOL_LIB_FILE:
        toolMgr->RunAction( KICAD_MANAGER_ACTIONS::editSymbols );
        packet = fullFileName.ToStdString();
        kiway.ExpressMail( FRAME_SCH_SYMBOL_EDITOR, MAIL_LIB_EDIT, packet );
        break;

    default:
        wxLaunchDefaultApplication( fullFileName );
        break;
    }
}


void KICAD_MANAGER_FRAME::ShowGitHistory()
{
    if( m_gitCommitPane )
    {
        // A hidden pane is not refreshed on project load, so it may still hold the previous session
        m_gitCommitPane->RefreshFileList();
        m_gitCommitPane->ShowHistory();
    }
}
