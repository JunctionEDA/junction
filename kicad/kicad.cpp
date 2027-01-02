/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2004-2015 Jean-Pierre Charras, jp.charras at wanadoo.fr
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

/**
 * @file kicad.cpp
 * Main KiCad project manager file.
 */


#include <crash_log.h>
#include <datasheet/offline.h>
#include <collab/collab_product.h>
#include <wx/filename.h>
#include <wx/log.h>
#include <wx/app.h>
#include <wx/stdpaths.h>
#include <wx/msgdlg.h>
#include <wx/cmdline.h>

#include <api/api_server.h>
#include <common.h>
#include <env_vars.h>
#include <file_history.h>
#include <hotkeys_basic.h>
#include <kiway.h>
#include <macros.h>
#include <paths.h>
#include <project.h>
#include <richio.h>
#include <settings/settings_manager.h>
#include <settings/kicad_settings.h>
#include <settings/common_settings.h>
#include <../include/startwizard/startwizard.h>
#include <systemdirsappend.h>
#include <thread_pool.h>
#include <trace_helpers.h>
#include <wildcards_and_files_ext.h>
#include <confirm.h>
#if defined( KICAD_NATIVE_MODEL_PREVIEW ) && defined( __WINDOWS__ )
#include <model_preview_manager.h>
#endif

#include <git/git_backend.h>
#include <git/libgit_backend.h>
#include <cstdlib>

#include "pgm_kicad.h"
#include "desktop_update.h"
#include "kicad_manager_frame.h"
#include "mergetool_frame.h"

#include <wx/crt.h>
#include <wx/evtloop.h>
#include <wx/weakref.h>

#include <kiplatform/app.h>
#include <kiplatform/environment.h>

// a dummy to quiet linking with EDA_BASE_FRAME::config();
#include <kiface_base.h>
#include <tools/kicad_manager_actions.h>
#include <tool/tool_manager.h>

#include <libraries/library_manager.h>


KIFACE_BASE& Kiface()
{
    // This function should never be called. It is only referenced from
    // EDA_BASE_FRAME::config() and this is only provided to satisfy the
    // linker, not to be actually called. Print the diagnostic to stderr
    // and abort — throwing here lets wxApp's top-level exception handler
    // pop a second modal dialog, which defeats the point of moving the
    // diagnostic to the terminal in the first place.
    wxFprintf( stderr,
               wxT( "Unexpected call to Kiface() in kicad/kicad.cpp — a "
                    "project-manager-process code path is reaching into a "
                    "kiface stub. Re-run with KICAD_TRACE=KICAD for a "
                    "backtrace.\n" ) );
    std::abort();
}


static PGM_KICAD program;

PGM_KICAD& PgmTop()
{
    return program;
}


bool PGM_KICAD::OnPgmInit()
{
    App().SetAppDisplayName( KICAD_COLLAB_PRODUCT_NAME );

#if defined(DEBUG)
    wxString absoluteArgv0 = wxStandardPaths::Get().GetExecutablePath();

    if( !wxIsAbsolutePath( absoluteArgv0 ) )
    {
        wxLogError( wxT( "No meaningful argv[0]" ) );
        return false;
    }
#endif

    // Initialize the git backend before trying to initialize individual programs
    SetGitBackend( new LIBGIT_BACKEND() );
    GetGitBackend()->Init();

    static const wxCmdLineEntryDesc desc[] = {
        { wxCMD_LINE_OPTION, "f", "frame", "Frame to load", wxCMD_LINE_VAL_STRING, 0 },
        { wxCMD_LINE_SWITCH, "n", "new", "New instance of KiCad, does not attempt to load previously open files",
          wxCMD_LINE_VAL_NONE, 0 },
        { wxCMD_LINE_SWITCH, nullptr, "mergetool",
          "Launch the 3-way merge tool. Expects four positional args: "
          "ANCESTOR OURS THEIRS MERGED. Intended as a `git mergetool` driver.",
          wxCMD_LINE_VAL_NONE, 0 },
#ifndef __WXOSX__
        { wxCMD_LINE_SWITCH, nullptr, "software-rendering", "Use software rendering instead of OpenGL",
          wxCMD_LINE_VAL_NONE, 0 },
#endif
        { wxCMD_LINE_PARAM, nullptr, nullptr, "File to load", wxCMD_LINE_VAL_STRING,
          wxCMD_LINE_PARAM_MULTIPLE | wxCMD_LINE_PARAM_OPTIONAL },
        { wxCMD_LINE_NONE, nullptr, nullptr, nullptr, wxCMD_LINE_VAL_NONE, 0 }
    };

    wxCmdLineParser parser( App().argc, App().argv );
    parser.SetDesc( desc );
    parser.Parse( false );

    bool mergetoolMode = parser.FoundSwitch( "mergetool" ) == wxCMD_SWITCH_ON;

    if( mergetoolMode && parser.GetParamCount() != 4 )
    {
        wxFprintf( stderr,
                   wxT( "kicad --mergetool expects four positional arguments: "
                        "ANCESTOR OURS THEIRS MERGED\n" ) );
        return false;
    }

    FRAME_T appType = mergetoolMode ? FRAME_MERGETOOL : KICAD_MAIN_FRAME_T;

    const struct
    {
        wxString name;
        FRAME_T  type;
        // clang-format off
    } frameTypes[] = { { wxT( "pcb" ), FRAME_PCB_EDITOR },
                       { wxT( "fpedit" ), FRAME_FOOTPRINT_EDITOR },
                       { wxT( "sch" ), FRAME_SCH },
                       { wxT( "calc" ), FRAME_CALC },
                       { wxT( "ds" ), FRAME_PL_EDITOR },
                       { wxT( "gerb" ), FRAME_GERBER },
                       { wxT( "" ), FRAME_T_COUNT } };
    // clang-format on

    wxString frameName;

    if( parser.Found( "frame", &frameName ) )
    {
        appType = FRAME_T_COUNT;

        for( const auto& it : frameTypes )
        {
            if( it.name == frameName )
                appType = it.type;
        }

        if( appType == FRAME_T_COUNT )
        {
            wxLogError( wxT( "Unknown frame: %s" ), frameName );
            return false;
        }
    }

#ifdef KICAD_UPDATE_CHECK
    // While a new version is being put in place this one must not start, or its files are replaced under it.  The
    // install opens Junction with these arguments as soon as it is done.  This comes before anything that takes time or
    // shows a window.  Only for the project manager: whoever started the merge tool, or an editor on its own, waits for
    // this very process.
    if( appType == KICAD_MAIN_FRAME_T )
    {
        std::vector<wxString> args;

        for( int i = 1; i < App().argc; ++i )
        {
            const wxString arg = App().argv[i];

            // The process number the Finder used to add
            if( !arg.StartsWith( wxS( "-psn_" ) ) )
                args.push_back( arg );
        }

        if( DESKTOP_UPDATE::HandOverToInstall( args ) )
            return false;
    }
#endif

    if( appType == KICAD_MAIN_FRAME_T )
    {
        Kiway.SetCtlBits( KFCTL_CPP_PROJECT_SUITE );
    }
    else
    {
        Kiway.SetCtlBits( KFCTL_STANDALONE );
    }

#ifndef __WXMAC__
    if( parser.Found( "software-rendering" ) )
    {
        wxSetEnv( "KICAD_SOFTWARE_RENDERING", "1" );
    }
#endif

    if( !InitPgm( false ) )
        return false;


    m_bm.InitSettings( new KICAD_SETTINGS );
    GetSettingsManager().RegisterSettings( PgmSettings() );
    GetSettingsManager().SetKiway( &Kiway );
    m_bm.Init();

    if( const COMMON_SETTINGS* cfg = Pgm().GetCommonSettings() )
    {
        if( cfg->m_Appearance.app_theme == APP_THEME::DARK )
            KIPLATFORM::APP::EnableDarkMode( true );
        else if( cfg->m_Appearance.app_theme == APP_THEME::AUTO )
            KIPLATFORM::APP::EnableDarkMode( false );
    }

    // Add search paths to feed the PGM_KICAD::SysSearch() function,
    // currently limited in support to only look for project templates
    {
        SEARCH_STACK bases;

        SystemDirsAppend( &bases );

        for( unsigned i = 0; i < bases.GetCount(); ++i )
        {
            wxFileName fn( bases[i], wxEmptyString );

            // Add KiCad template file path to search path list.
            fn.AppendDir( wxT( "template" ) );

            // Only add path if exists and can be read by the user.
            if( fn.DirExists() && fn.IsDirReadable() )
                m_bm.m_search.AddPaths( fn.GetPath() );
        }

        auto insertExpanded = [&]( const wxString& aValue )
        {
            wxString resolved = ExpandEnvVarSubstitutions( aValue, nullptr );

            // Skip values that still contain unresolved variable references so we don't
            // pollute the search stack with paths like "${MISSING}/templates".
            if( resolved.Contains( wxT( "${" ) ) || resolved.Contains( wxT( "$(" ) ) )
                return;

            m_bm.m_search.Insert( resolved, 0 );
        };

        // The versioned TEMPLATE_DIR takes precedence over the search stack template path.
        if( std::optional<wxString> v = ENV_VAR::GetVersionedEnvVarValue( GetLocalEnvVariables(),
                                                                          wxT( "TEMPLATE_DIR" ) ) )
        {
            if( !v->IsEmpty() )
                insertExpanded( *v );
        }

        // We've been adding system (installed default) search paths so far, now for user paths
        // The default user search path is inside KIPLATFORM::ENV::GetDocumentsPath()
        m_bm.m_search.Insert( PATHS::GetUserTemplatesPath(), 0 );

        // ...but the user can override that default with the KICAD_USER_TEMPLATE_DIR env var.
        // The value may itself reference other KiCad path variables, so expand them here.
        ENV_VAR_MAP_CITER it = GetLocalEnvVariables().find( "KICAD_USER_TEMPLATE_DIR" );

        if( it != GetLocalEnvVariables().end() && it->second.GetValue() != wxEmptyString )
            insertExpanded( it->second.GetValue() );
    }

    wxFrame*              frame         = nullptr;
    KIWAY_PLAYER*         playerFrame   = nullptr;
    KICAD_MANAGER_FRAME*  managerFrame  = nullptr;
    MERGETOOL_FRAME*      mergetoolFrame = nullptr;

    // Editor frames register their API handlers in their constructors, so the API server must
    // be live before any frame is built.  The short-lived --mergetool driver skips it to avoid
    // contending for the singleton IPC socket.
    if( appType != FRAME_MERGETOOL )
    {
        m_api_server = std::make_unique<KICAD_API_SERVER>();
        m_api_common_handler = std::make_unique<API_HANDLER_COMMON>();
        m_api_server->RegisterHandler( m_api_common_handler.get() );
        m_api_libraries_handler = std::make_unique<API_HANDLER_LIBRARIES>(
                LIBRARY_TABLE_TYPE::DESIGN_BLOCK );
        m_api_server->RegisterHandler( m_api_libraries_handler.get() );

        // The workspace framework owns backend processes, so it lives at the
        // application level to survive editor frame recreation
        HostMdwFramework();
    }

    if( appType == FRAME_MERGETOOL )
    {
        // A later project load can change the working directory, so resolve git's relative paths now
        auto absolute = [&]( size_t aIndex )
        {
            wxFileName fn( parser.GetParam( aIndex ) );
            fn.MakeAbsolute();
            return fn.GetFullPath();
        };

        MERGETOOL_PATHS paths{ absolute( 0 ), absolute( 1 ), absolute( 2 ), absolute( 3 ) };
        mergetoolFrame = new MERGETOOL_FRAME( &Kiway, nullptr, paths );
        frame          = mergetoolFrame;
    }
    else if( appType == KICAD_MAIN_FRAME_T )
    {
        managerFrame = new KICAD_MANAGER_FRAME( nullptr, KICAD_COLLAB_PRODUCT_NAME, wxDefaultPosition,
                                                wxWindow::FromDIP( wxSize( 775, -1 ), NULL ) );
        frame = managerFrame;

        STARTWIZARD startWizard;
        startWizard.CheckAndRun( frame );
    }
    else
    {
        // Use KIWAY to create a top window, which registers its existence also.
        // "TOP_FRAME" is a macro that is passed on compiler command line from CMake,
        // and is one of the types in FRAME_T.
        playerFrame = Kiway.Player( appType, true );
        frame = playerFrame;

        if( frame == nullptr )
        {
            return false;
        }
    }

    App().SetTopWindow( frame );

    if( playerFrame )
        App().SetAppDisplayName( playerFrame->GetAboutTitle() );

    Kiway.SetTop( frame );

    KIPLATFORM::ENV::SetAppDetailsForWindow( frame, '"' + wxStandardPaths::Get().GetExecutablePath() + '"' + " -n",
                                             frame->GetTitle() );

    KICAD_SETTINGS* settings = static_cast<KICAD_SETTINGS*>( PgmSettings() );

    GetLibraryManager().LoadGlobalTables();

    wxString projToLoad;

    HideSplash();

    bool loaded = false;   // a project was opened (the smoke test below needs one)

    if( playerFrame && parser.GetParamCount() )
    {
        // Now after the frame processing, the rest of the positional args are files
        std::vector<wxString> fileArgs;
        /*
            gerbview handles multiple project data files, i.e. gerber files on
            cmd line. Others currently do not, they handle only one. For common
            code simplicity we simply pass all the arguments in however, each
            program module can do with them what they want, ignore, complain
            whatever.  We don't establish policy here, as this is a multi-purpose
            launcher.
        */

        for( size_t i = 0; i < parser.GetParamCount(); i++ )
            fileArgs.push_back( parser.GetParam( i ) );

        // special attention to a single argument: argv[1] (==argSet[0])
        if( fileArgs.size() == 1 )
        {
            wxFileName argv1( fileArgs[0] );

#if defined( PGM_DATA_FILE_EXT )
            // PGM_DATA_FILE_EXT, if present, may be different for each compile,
            // it may come from CMake on the compiler command line, but often does not.
            // This facility is mostly useful for those program footprints
            // supporting a single argv[1].
            if( !argv1.GetExt() )
                argv1.SetExt( wxT( PGM_DATA_FILE_EXT ) );
#endif
            argv1.MakeAbsolute();

            fileArgs[0] = argv1.GetFullPath();
        }

        // Use the KIWAY_PLAYER::OpenProjectFiles() API function:
        if( !playerFrame->OpenProjectFiles( fileArgs ) )
        {
            // OpenProjectFiles() API asks that it report failure to the UI.
            // Nothing further to say here.

            // Fail the process startup if the file could not be opened,
            // although this is an optional choice, one that can be reversed
            // also in the KIFACE specific OpenProjectFiles() return value.
            return false;
        }
    }
    else if( managerFrame )
    {
        if( parser.GetParamCount() > 0 )
        {
            wxFileName tmp = parser.GetParam( 0 );

            if( tmp.GetExt() != FILEEXT::ProjectFileExtension && tmp.GetExt() != FILEEXT::LegacyProjectFileExtension )
            {
                DisplayErrorMessage( nullptr, wxString::Format( _( "File '%s'\n"
                                                                   "does not appear to be a KiCad project file." ),
                                                                tmp.GetFullPath() ) );
            }
            else
            {
                projToLoad = tmp.GetFullPath();
            }
        }

        bool restoreSession = projToLoad.empty() && !settings->m_OpenProjects.empty() && !parser.FoundSwitch( "new" );

#ifdef __WXMAC__
        // Launch Services' `open -n` starts a new process without passing our own --new switch.
        if( managerFrame->IsEmptyExtraWindow() )
            restoreSession = false;
#endif

        if( restoreSession )
        {
            projToLoad = settings->m_OpenProjects.front();
            settings->m_OpenProjects.erase( settings->m_OpenProjects.begin() );
        }

        auto loadProject = [managerFrame, projToLoad]()
        {
            wxFileName fn( projToLoad );

            if( !projToLoad.empty() && fn.FileExists()
                    && ( fn.GetExt() == FILEEXT::ProjectFileExtension
                         || fn.GetExt() == FILEEXT::LegacyProjectFileExtension ) )
            {
                fn.MakeAbsolute();

                if( managerFrame->LoadProject( fn ) )
                    return true;
            }

            managerFrame->PreloadAllLibraries();
            return false;
        };

#ifdef __WXMAC__
        // Finder delivers the initial document after OnInit, before the first queued
        // callback. Give it priority over the saved project on a cold launch.
        if( restoreSession )
        {
            managerFrame->CallAfter(
                    [managerFrame, loadProject]()
                    {
                        if( !managerFrame->IsProjectActive() )
                            loadProject();
                    } );
        }
        else
#endif
            loaded = loadProject();
    }

    if( mergetoolFrame )
    {
        // Closing the host frame must not replace the merge result with an exit code of zero.
        App().SetExitOnFrameDelete( false );

        // Stay hidden; the merge dialog is its own modal. The frame just needs
        // to be the wxApp top window so the modal has a parent and the wxApp
        // loop has something to drive. Defer the run via CallAfter so the
        // event loop is up before ShowModal spins its nested loop. The
        // wxWeakRef guards against the frame being destroyed (window-manager
        // close, fatal init) before the callback fires.
        wxWeakRef<MERGETOOL_FRAME> mergeToolFrameRef( mergetoolFrame );

        mergetoolFrame->CallAfter(
                [mergeToolFrameRef]() mutable
                {
                    if( !mergeToolFrameRef || mergeToolFrameRef->IsBeingDeleted() )
                        return;

                    int exitCode = mergeToolFrameRef->RunMerge();

                    // Propagate the merge JOB's exit code to the kicad
                    // process exit status so `git mergetool` sees a non-zero
                    // status on unresolved conflicts.
                    if( wxEventLoopBase* loop = wxTheApp->GetMainLoop() )
                        loop->ScheduleExit( exitCode );

                    mergeToolFrameRef->Close( true );
                } );
    }
    else
    {
        frame->Show( true );
        frame->Raise();

        // The launch tests' smoke test (pcbnew/smoke_test.cpp) where pcbnew has no app of its own (macOS):
        // open the project's board, which runs the test.
        if( managerFrame && loaded && wxGetEnv( wxS( "JX_SMOKE_TEST" ), nullptr ) )
        {
            managerFrame->CallAfter(
                    [managerFrame]()
                    {
                        managerFrame->GetToolManager()->RunAction( KICAD_MANAGER_ACTIONS::editPCB );
                    } );
        }

#if defined( KICAD_NATIVE_MODEL_PREVIEW ) && defined( __WINDOWS__ )
        frame->CallAfter( [frame] { MaybeShowModelPreviewSetupPrompt( frame ); } );
#endif
    }

    if( m_api_server )
        m_api_server->SetReadyToReply();

    return true;
}


int PGM_KICAD::OnPgmRun()
{
    return 0;
}


void PGM_KICAD::OnPgmExit()
{
    // Signal all background library preloads to abort before waiting for the thread pool.
    // The design block preload runs on the global thread pool and checks this flag; without
    // setting it here the pool wait below can block for up to 120 seconds.
    m_libraryPreloadAbort.store( true );

    DATASHEET::CancelDownloads();

    // Abort and wait on any background jobs, if InitPgm() got far enough to start the pool
    if( m_singleton.m_ThreadPool )
    {
        GetKiCadThreadPool().purge();
        GetKiCadThreadPool().wait();
    }

    Kiway.OnKiwayEnd();

    // Tear the backends down before the API server so their event channels close
    // against a live host
    DestroyMdwFramework();
    m_api_server.reset();

    if( m_settings_manager && m_settings_manager->IsOK() )
    {
        SaveCommonSettings();
        m_settings_manager->Save();
    }

    // Destroy PGM_KICAD earlier than wxApp and static destruction would
    Destroy();

    if( GIT_BACKEND* backend = GetGitBackend() )
    {
        backend->Shutdown();
        delete backend;
        SetGitBackend( nullptr );
    }
}


// An editor or a dialog can be the top window. KiCad frames need C++ RTTI here,
// as wxDynamicCast would match any wxFrame.
static KICAD_MANAGER_FRAME* findProjectManager()
{
    for( wxWindow* window : wxTopLevelWindows )
    {
        if( auto* frame = dynamic_cast<KICAD_MANAGER_FRAME*>( window ) )
            return frame;
    }

    return nullptr;
}


#ifdef __WXMAC__
void PGM_KICAD::MacNewWindow( wxWindow* aParent, const wxString& aProject )
{
    // Each manager needs its own KIWAY and active project. Run this bundle's actual
    // executable so Launch Services cannot redirect the request back to us.
    wxWCharBuffer executable = wxStandardPaths::Get().GetExecutablePath().wc_str();
    wxWCharBuffer project = aProject.wc_str();
    const wchar_t* args[] = { executable.data(), L"--new", aProject.empty() ? nullptr : project.data(), nullptr };

    wxExecuteEnv env;
    wxGetEnvMap( &env.env );
    env.env.erase( PROJECT_VAR_NAME );

    if( !wxExecute( args, wxEXEC_ASYNC | wxEXEC_MAKE_GROUP_LEADER, nullptr, &env ) )
        DisplayErrorMessage( aParent, _( "Could not open a new Junction window." ) );
}
#endif


void PGM_KICAD::MacOpenFile( const wxString& aFileName )
{
#ifdef __WXMAC__
    KICAD_MANAGER_FRAME* frame = findProjectManager();

    if( !frame || !wxFileExists( aFileName ) )
        return;

    wxFileName file( aFileName );

    if( frame->IsProjectActive() && !file.SameAs( wxFileName( frame->GetProjectFileName() ) ) )
    {
        MacNewWindow( frame, aFileName );
        return;
    }

    if( frame->IsIconized() )
        frame->Iconize( false );

    frame->Raise();

    if( !frame->IsProjectActive() )
        frame->LoadProject( file );
#endif
}


void PGM_KICAD::Destroy()
{
    // unlike a normal destructor, this is designed to be called more
    // than once safely:

    m_bm.End();

    PGM_BASE::Destroy();
}


KIWAY  Kiway( KFCTL_CPP_PROJECT_SUITE );

#ifdef NDEBUG
// Define a custom assertion handler
void CustomAssertHandler(const wxString& file,
                         int line,
                         const wxString& func,
                         const wxString& cond,
                         const wxString& msg)
{
    Pgm().HandleAssert( file, line, func, cond, msg );
}
#endif

/**
 * Not publicly visible because most of the action is in #PGM_KICAD these days.
 */
struct APP_KICAD : public wxApp
{
    APP_KICAD() : wxApp()
    {
        SetPgm( &program );

        // Init the environment each platform wants
        KIPLATFORM::ENV::Init();
    }


    bool OnInit()           override
    {
        for( int i = 1; i < wxApp::argc; ++i )
        {
            if( wxString( wxApp::argv[i] ).StartsWith( wxS( "kicad-collab://" ) ) )
            {
                m_pendingCollabUrl = wxApp::argv[i];
                break;
            }
        }

#ifdef NDEBUG
        // These checks generate extra assert noise
        wxSizerFlags::DisableConsistencyChecks();
        wxDISABLE_DEBUG_SUPPORT();
        wxSetAssertHandler( CustomAssertHandler );
#endif

        // Perform platform-specific init tasks
        if( !KIPLATFORM::APP::Init() )
            return false;

#ifndef DEBUG
        // Enable logging traces to the console in release build.
        // This is usually disabled, but it can be useful for users to run to help
        // debug issues and other problems.
        if( wxGetEnv( wxS( "KICAD_ENABLE_WXTRACE" ), nullptr ) )
        {
            wxLog::EnableLogging( true );
            wxLog::SetLogLevel( wxLOG_Trace );
        }
#endif

        // An escaping exception would skip OnPgmExit() and crash the static teardown
        try
        {
            if( program.OnPgmInit() )
            {
#ifdef __WXMAC__
                // Take over kAEGetURL delivery from wx: a kicad-collab:// link opened
                // while the app is already running must reach the manager reliably.
                KIPLATFORM::APP::RegisterURLSchemeHandler(
                        [this]( const wxString& aUrl )
                        {
                            MacOpenURL( aUrl );
                        } );
#endif

                // A kicad-collab:// URL that launched us (via MacOpenURL before the
                // frame existed, or an argv on Windows/Linux) is flushed now.
                if( !m_pendingCollabUrl.IsEmpty() )
                    CallAfter( [this]() { flushPendingCollabUrl(); } );

                return true;
            }
        }
        catch( ... )
        {
            Pgm().HandleException( std::current_exception() );
        }

        program.OnPgmExit();
        return false;
    }

#ifdef __WXMAC__
    // The web "Open in KiCad" button uses the kicad-collab:// scheme; macOS
    // delivers it here (declared in the bundle's CFBundleURLTypes).  Stash and
    // flush from the event loop: at delivery time the manager frame may not be
    // the top window (an editor can be frontmost) or may not exist yet.
    void MacOpenURL( const wxString& aUrl ) override
    {
        if( !aUrl.StartsWith( wxS( "kicad-collab://" ) ) )
            return;
        m_pendingCollabUrl = aUrl;
        CallAfter( [this]() { flushPendingCollabUrl(); } );
    }
#endif

    // Route a stashed kicad-collab:// link to the project manager.
    void flushPendingCollabUrl()
    {
        if( m_pendingCollabUrl.IsEmpty() )
            return;

        if( KICAD_MANAGER_FRAME* frame = findProjectManager() )
        {
            wxString url = m_pendingCollabUrl;
            m_pendingCollabUrl.Clear();
            frame->HandleCollabJoinLink( url );
        }
        // Manager not up yet (launched by the URL); OnInit flushes again.
    }

    wxString m_pendingCollabUrl;

    int OnExit() override
    {
        // Drain wxPendingDelete (frames deferred via Destroy()) before tearing down
        // PGM_BASE singletons. On macOS the dock-quit path leaves frames in this
        // queue at OnExit() time, and their canvas destructors call into
        // Pgm().GetGLContextManager(). Running OnPgmExit() first would null that
        // pointer out from under them. See https://gitlab.com/kicad/code/kicad/-/issues/23373
        int ret = wxApp::OnExit();

        // Avoid wxLog crashing when used in destructors invoked from OnPgmExit().
        wxLog::EnableLogging( false );

        program.OnPgmExit();
        program.ExitIfTeardownUnsafe();

        return ret;
    }


    int OnRun() override
    {
        int ret = -1;

        try
        {
            ret = wxApp::OnRun();
        }
        catch(...)
        {
            Pgm().HandleException( std::current_exception() );
        }

        program.SetRunResult( ret );

        return ret;
    }


    void OnUnhandledException() override
    {
        CRASH_LOG::RecordException( std::current_exception(), wxS( "unhandled" ) );
        Pgm().HandleException( std::current_exception(), true );
    }


    int FilterEvent( wxEvent& aEvent ) override
    {
        return Pgm().FilterAppEvent( aEvent );
    }

#if defined( DEBUG )
    /**
     * Process any unhandled events at the application level.
     */
    bool ProcessEvent( wxEvent& aEvent ) override
    {
        if( aEvent.GetEventType() == wxEVT_CHAR || aEvent.GetEventType() == wxEVT_CHAR_HOOK )
        {
            wxKeyEvent* keyEvent = static_cast<wxKeyEvent*>( &aEvent );

            if( keyEvent )
            {
                wxLogTrace( kicadTraceKeyEvent, "APP_KICAD::ProcessEvent %s", dump( *keyEvent ) );
            }
        }

        return wxApp::ProcessEvent( aEvent );
    }

    /**
     * Override main loop exception handling on debug builds.
     *
     * It can be painfully difficult to debug exceptions that happen in wxUpdateUIEvent
     * handlers.  The override provides a bit more useful information about the exception
     * and a breakpoint can be set to pin point the event where the exception was thrown.
     */
    bool OnExceptionInMainLoop() override
    {
        try
        {
            throw;
        }
        catch(...)
        {
            Pgm().HandleException( std::current_exception() );
        }

        return false;   // continue on. Return false to abort program
    }
#else
    /**
     * Release builds: an error that escapes an event handler is recorded as a crash report and the editor keeps
     * running, so the person can save their work (common/crash_log.cpp).  wx's default would end the program.
     */
    bool OnExceptionInMainLoop() override
    {
        return CRASH_LOG::HandleMainLoopException();
    }
#endif

    /**
     * Set MacOS file associations.
     *
     * @see http://wiki.wxwidgets.org/WxMac-specific_topics
     */
#if defined( __WXMAC__ )
    void MacOpenFile( const wxString& aFileName ) override
    {
        Pgm().MacOpenFile( aFileName );
    }
#endif
};

IMPLEMENT_APP( APP_KICAD )


// The C++ project manager supports one open PROJECT, so Prj() calls within
// this link image need this function.
PROJECT& Prj()
{
    return Kiway.Prj();
}
