/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2023 Mark Roszko <mark.roszko@gmail.com>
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

#include "update_manager.h"

#include <background_jobs_monitor.h>
#include <collab/collab_product.h>
#include <confirm.h>
#include <dialogs/dialog_update_notice.h>
#include <json_common.h>
#include <kicad_curl/kicad_curl.h>
#include <kicad_curl/kicad_curl_easy.h>
#include <kidialog.h>
#include <pgm_base.h>
#include <settings/kicad_settings.h>
#include <settings/settings_manager.h>
#include <ui_events.h>
#include <widgets/wx_infobar.h>

#include <wx/app.h>
#include <wx/arrstr.h>
#include <wx/ffile.h>
#include <wx/frame.h>
#include <wx/hyperlink.h>
#include <wx/log.h>
#include <wx/sizer.h>
#include <wx/stattext.h>
#include <wx/translation.h>
#include <wx/utils.h>

#include <algorithm>
#include <string>

static const wxChar* traceUpdate = wxT( "JUNCTION_UPDATE" );

/// An answer about the newest release that is longer than this is not one.
static const size_t MAX_ANSWER_SIZE = 20480;

/// The infobar's text gets this much room at least, or else some of the links go into a menu.
static const int ROOM_FOR_TEXT = 170;

/// How often the server is asked while Junction stays open, and how often the clock is looked at for that.
static const wxTimeSpan CHECK_EVERY = wxTimeSpan::Hours( 24 );
static const int        LOOK_EVERY_MS = 60 * 60 * 1000;


/// "2.10.1" -> {2, 10, 1}; anything after the numbers ("-rc1", "+abc") is ignored.
static std::vector<long> versionParts( const wxString& aVersion )
{
    std::vector<long> parts;
    wxString          v = aVersion;

    v.Trim( false ).Trim( true );

    if( v.StartsWith( wxS( "v" ) ) || v.StartsWith( wxS( "V" ) ) )
        v = v.Mid( 1 );

    long  cur = 0;
    bool  any = false;

    for( wxUniChar c : v )
    {
        if( c >= '0' && c <= '9' )
        {
            cur = cur * 10 + ( c - '0' );
            any = true;
        }
        else if( c == '.' && any )
        {
            parts.push_back( cur );
            cur = 0;
            any = false;
        }
        else
        {
            break;
        }
    }

    if( any )
        parts.push_back( cur );

    return parts;
}


/// True when aOffered is a later version than aCurrent.
bool UPDATE_MANAGER::IsNewerVersion( const wxString& aOffered, const wxString& aCurrent )
{
    std::vector<long> a = versionParts( aOffered );
    std::vector<long> b = versionParts( aCurrent );

    if( a.empty() )
        return false;

    size_t n = std::max( a.size(), b.size() );
    a.resize( n, 0 );
    b.resize( n, 0 );

    return a > b;
}


/// Whether aVersion looks like a release's number.  It ends up in texts, addresses and folder names.
static bool isVersion( const wxString& aVersion )
{
    if( aVersion.length() > 32 || versionParts( aVersion ).empty() )
        return false;

    return std::all_of( aVersion.begin(), aVersion.end(),
                        []( wxUniChar c )
                        {
                            return c.IsAscii() && ( wxIsalnum( c ) || c == '.' || c == '-' || c == '+' );
                        } );
}


static KICAD_SETTINGS* settings()
{
    return GetAppSettings<KICAD_SETTINGS>( "kicad" );
}


/// Whether the person lets Junction download and install new releases by itself.
static bool isAutomatic()
{
    const KICAD_SETTINGS* cfg = settings();

    return cfg && cfg->m_KiCadUpdateCheck && cfg->m_KiCadInstallUpdates;
}


/// Whether the person chose Skip This Version for aVersion.
static bool isSkipped( const wxString& aVersion )
{
    const KICAD_SETTINGS* cfg = settings();

    return cfg && !aVersion.IsEmpty() && cfg->m_lastReceivedUpdate == aVersion;
}


/**
 * Runs the request that is set up on aCurl and returns curl's result.
 *
 * Not with KICAD_CURL_EASY::Perform(): that one looks only once a second whether it should stop, and waits for a name
 * that is still being looked up, which can take a minute.  Junction waits for this when it quits.
 */
static CURLcode transfer( KICAD_CURL_EASY& aCurl, BACKGROUND_JOB_REPORTER& aReporter )
{
    CURL*    easy = aCurl.GetCurl();
    CURLM*   multi = curl_multi_init();
    CURLcode result = CURLE_ABORTED_BY_CALLBACK;

    curl_easy_setopt( easy, CURLOPT_NOSIGNAL, 1L );   // this is not the main thread

#if LIBCURL_VERSION_NUM >= 0x075700
    curl_easy_setopt( easy, CURLOPT_QUICK_EXIT, 1L );
#endif

    curl_multi_add_handle( multi, easy );

    for( int running = 1; running && aReporter.KeepRefreshing() && !KICAD_CURL::IsShuttingDown(); )
    {
        if( curl_multi_perform( multi, &running ) != CURLM_OK )
            break;

        if( running && curl_multi_poll( multi, nullptr, 0, 100, nullptr ) != CURLM_OK )
            break;
    }

    int left = 0;

    while( CURLMsg* message = curl_multi_info_read( multi, &left ) )
    {
        if( message->msg == CURLMSG_DONE )
            result = message->data.result;
    }

    curl_multi_remove_handle( multi, easy );
    curl_multi_cleanup( multi );
    return result;
}


/// Receives an answer.  One that is too long ends the transfer.
static size_t keepAnswer( char* aData, size_t aSize, size_t aCount, void* aText )
{
    std::string* text = static_cast<std::string*>( aText );

    if( text->size() + aSize * aCount > MAX_ANSWER_SIZE )
    {
        text->clear();
        return 0;
    }

    text->append( aData, aSize * aCount );
    return aSize * aCount;
}


/**
 * Asks Junction's own site for the newest desktop release: GET /api/desktop/latest, which answers
 * {version, release_date, details_url, downloads_url, automatic}.
 *
 * @param aError receives why there is no answer, a sentence for a person who asked.
 */
static std::optional<UPDATE_MANAGER::RELEASE> askForNewest( BACKGROUND_JOB_REPORTER& aReporter, wxString* aError )
{
    const wxString  url = DESKTOP_UPDATE::ServerUrl( wxS( "/api/desktop/latest" ) );
    std::string     body;
    KICAD_CURL_EASY curl;

    aReporter.Report( _( "Checking for a newer Junction" ) );

    curl.SetURL( url.ToUTF8().data() );
    curl.SetFollowRedirects( true );
    curl.SetConnectTimeout( 15L );
    curl.SetTimeout( 30L );
    curl_easy_setopt( curl.GetCurl(), CURLOPT_WRITEFUNCTION, keepAnswer );
    curl_easy_setopt( curl.GetCurl(), CURLOPT_WRITEDATA, &body );

    const CURLcode code = transfer( curl, aReporter );

    if( code != CURLE_OK && code != CURLE_WRITE_ERROR )
    {
        *aError = wxString::Format( _( "junctioneda.com could not be reached: %s. Check your internet connection and "
                                       "try again." ),
                                    wxString::FromUTF8( curl.GetErrorText( code ) ) );
        return std::nullopt;
    }

    const int status = curl.GetResponseStatusCode();

    if( status != 200 )
    {
        *aError = DESKTOP_UPDATE::ServerError( body );

        if( aError->IsEmpty() )
            *aError = wxString::Format( _( "junctioneda.com answered with error %d. Try again later." ), status );

        return std::nullopt;
    }

    try
    {
        const nlohmann::json answer = nlohmann::json::parse( body );

        auto text = [&]( const char* aKey )
        {
            return wxString::FromUTF8( answer.value( aKey, std::string() ) );
        };

        UPDATE_MANAGER::RELEASE newest{ text( "version" ), text( "details_url" ), text( "downloads_url" ),
                                        answer.value( "automatic", true ) };

        if( isVersion( newest.version ) )
            return newest;
    }
    catch( const std::exception& e )
    {
        wxLogTrace( traceUpdate, wxS( "cannot read the answer about the newest release: %s" ), e.what() );
    }

    *aError = _( "junctioneda.com gave an answer that Junction does not understand. Try again later." );
    return std::nullopt;
}


/// aText as one sentence: what a server, a file system or a helper says often has no full stop.
static wxString sentence( const wxString& aText )
{
    wxString text = aText;

    text.Replace( wxS( "\n" ), wxS( " " ) );
    text.Trim( true ).Trim( false );

    if( !text.IsEmpty() && wxString( wxS( ".!?" ) ).Find( text.Last() ) == wxNOT_FOUND )
        text += wxS( "." );

    return text;
}


/// That aVersion could not be installed, and why.  A reason that names the version says it all.
static wxString failureText( const wxString& aVersion, const wxString& aWhy )
{
    const wxString why = sentence( aWhy );

    if( why.IsEmpty() )
        return wxString::Format( _( "Junction %s could not be installed." ), aVersion );

    if( why.Contains( aVersion ) )
        return why;

    return wxString::Format( _( "Junction %s could not be installed: %s" ), aVersion, why );
}


/// aText with line breaks so that no line is wider than aWidth in aWindow's font.  A word that is wider, as the path of
/// a folder can be, is broken too, which wxTextWrapper does not do.
static wxString wrapText( const wxWindow* aWindow, const wxString& aText, int aWidth )
{
    wxString lines;
    wxString line;

    auto fits = [&]( const wxString& aLine )
    {
        return aWindow->GetTextExtent( aLine ).x <= aWidth;
    };

    for( const wxString& word : wxSplit( aText, ' ', '\0' ) )
    {
        if( !line.IsEmpty() && !fits( line + wxS( " " ) + word ) )
        {
            lines += line + wxS( "\n" );
            line.clear();
        }

        line += ( line.IsEmpty() ? wxS( "" ) : wxS( " " ) ) + word;

        while( line.length() > 1 && !fits( line ) )
        {
            size_t count = line.length() - 1;

            while( count > 1 && !fits( line.Left( count ) ) )
                count--;

            lines += line.Left( count ) + wxS( "\n" );
            line = line.Mid( count );
        }
    }

    return lines + line;
}


UPDATE_MANAGER::UPDATE_MANAGER( wxFrame* aFrame, WX_INFOBAR* aInfoBar ) :
        m_frame( aFrame ),
        m_infoBar( aInfoBar ),
        m_alive( std::make_shared<bool>( true ) )
{
    wxGetEnv( wxS( "JX_UPDATE_TEST" ), &m_testLog );

    m_timer.Bind( wxEVT_TIMER,
                  [this]( wxTimerEvent& )
                  {
                      onTimer();
                  } );

    m_dialogTimer.Bind( wxEVT_TIMER,
                        [this]( wxTimerEvent& )
                        {
                            if( m_dialog )
                                whenFree( std::exchange( m_dialog, {} ) );
                        } );

    // The infobar and the frame outlive this object by a moment, so what they call checks that it is still there
    m_infoBar->SetCallback(
            [this, alive = m_alive]()
            {
                if( *alive )
                    onBarClosed();
            } );

    m_infoBar->GetParent()->Bind( wxEVT_SIZE,
                                  [this, alive = m_alive]( wxSizeEvent& aEvent )
                                  {
                                      aEvent.Skip();

                                      if( *alive && barIsOurs() )
                                          post( [this]() { fitBar(); } );
                                  } );

    // An error or a warning is not shown while the infobar is in use, and ours can be there for days: make room, and
    // come back when it is closed.  This runs before the frame's own handler, which was bound earlier.
    auto makeRoom = [this, alive = m_alive]( wxCommandEvent& aEvent )
    {
        aEvent.Skip();

        if( *alive && barIsOurs() )
            dismissBar();
    };

    m_frame->Bind( EDA_EVT_SHOW_ERROR_INFOBAR, makeRoom );
    m_frame->Bind( EDA_EVT_SHOW_WARNING_INFOBAR, makeRoom );
}


UPDATE_MANAGER::~UPDATE_MANAGER()
{
    Stop();
}


void UPDATE_MANAGER::Stop()
{
    // For good, also for a second click on Restart Now that waits its turn: on Windows events go on while the
    // permission prompt is up
    *m_alive = false;
    m_timer.Stop();
    m_dialogTimer.Stop();
    cancel();
}


// ------------------------------------------------------------------------------------------------- the thread

void UPDATE_MANAGER::post( std::function<void()> aWork )
{
    wxTheApp->CallAfter(
            [alive = m_alive, work = std::move( aWork )]()
            {
                if( *alive )
                    work();
            } );
}


void UPDATE_MANAGER::run( std::function<void( BACKGROUND_JOB_REPORTER& )> aWork, std::function<void()> aThen )
{
    m_job = Pgm().GetBackgroundJobMonitor().Create( _( "Junction Update" ) );

    // A thread of its own, never the shared pool: a firewall that drops packets parks this in connect(), and everything
    // that waits for a pool worker would wait with it
    m_task = std::async( std::launch::async,
                         [this, job = m_job, id = ++m_run, work = std::move( aWork ), then = std::move( aThen )]()
                         {
                             try
                             {
                                 work( *job->m_reporter );
                             }
                             catch( ... )
                             {
                                 // aThen finds the result as it was before, which means no answer or not ready
                                 wxLogTrace( traceUpdate, wxS( "exception on the update thread" ) );
                             }

                             post( [this, id, then]()
                                   {
                                       if( id != m_run )
                                           return;

                                       endJob();
                                       then();
                                   } );
                         } );
}


void UPDATE_MANAGER::endJob()
{
    if( m_job )
        Pgm().GetBackgroundJobMonitor().Remove( m_job );

    m_job.reset();
}


void UPDATE_MANAGER::cancel()
{
    if( m_job )
        m_job->m_reporter->Cancel();

    if( m_task.valid() )
        m_task.wait();

    // What it still had to say was the answer to a check that was given up
    ++m_run;
    m_staging.clear();
    endJob();
}


// ------------------------------------------------------------------------------------------------- the checks

void UPDATE_MANAGER::Start()
{
    auto last = std::make_shared<DESKTOP_UPDATE::RESULT>();

    run(
            [last]( BACKGROUND_JOB_REPORTER& )
            {
                *last = DESKTOP_UPDATE::TakeLastResult();
            },
            [this, last]()
            {
                onLastResult( *last );
            } );

    m_automatic = isAutomatic();
    m_timer.Start( LOOK_EVERY_MS );
}


void UPDATE_MANAGER::onTimer()
{
    const KICAD_SETTINGS* cfg = settings();

    if( m_job || !cfg || !cfg->m_KiCadUpdateCheck )
        return;

    // By the clock and not with one long timer, which stands still while the computer sleeps.  As long as the server
    // has not answered it is asked every time.
    const wxTimeSpan since = m_lastCheck.IsValid() ? wxDateTime::Now() - m_lastCheck : CHECK_EVERY;

    if( since >= CHECK_EVERY || since.IsNegative() )
        check();
}


void UPDATE_MANAGER::CheckByHand()
{
    if( !*m_alive )
        return;

    if( !m_staging.IsEmpty() )
    {
        m_awaited = true;
        sayDownloading( m_staging );
        return;
    }

    m_byHand = true;

    if( !m_job )
        check();
}


void UPDATE_MANAGER::check()
{
    struct ANSWER
    {
        std::optional<RELEASE> newest;
        wxString               error;
    };

    auto answer = std::make_shared<ANSWER>();

    run(
            [answer]( BACKGROUND_JOB_REPORTER& aReporter )
            {
                answer->newest = askForNewest( aReporter, &answer->error );

                // A release that was taken back after it got here must not install
                if( answer->newest )
                    DESKTOP_UPDATE::Offered( answer->newest->version, answer->newest->automatic );
            },
            [this, answer]()
            {
                onAnswer( answer->newest, answer->error );
            } );
}


bool UPDATE_MANAGER::InstallsByItself() const
{
    return isAutomatic() && !isSkipped( DESKTOP_UPDATE::StagedVersion().value_or( wxString() ) );
}


bool UPDATE_MANAGER::installs( const wxString& aVersion ) const
{
    return m_askedFor == aVersion || ( isAutomatic() && !isSkipped( aVersion ) );
}


bool UPDATE_MANAGER::canInstall( const wxString& aVersion, wxString* aWhy ) const
{
    if( m_newest && m_newest->version == aVersion && !m_newest->automatic )
    {
        if( aWhy )
            *aWhy = _( "Automatic updates are paused at the moment." );

        return false;
    }

    return DESKTOP_UPDATE::CanInstallHere( aWhy );
}


void UPDATE_MANAGER::onLastResult( const DESKTOP_UPDATE::RESULT& aResult )
{
    using OUTCOME = DESKTOP_UPDATE::RESULT::OUTCOME;

    const std::optional<wxString> staged = DESKTOP_UPDATE::StagedVersion();
    const bool declined = aResult.outcome == OUTCOME::DECLINED;
    const bool failed = aResult.outcome == OUTCOME::FAILED;

    if( ( failed || declined ) && testFail( aResult.message ) )
        return;

    // Asked for in an earlier start, and it still installs whatever the settings say
    if( staged && DESKTOP_UPDATE::StagedByHand() )
        m_askedFor = *staged;

    if( aResult.outcome == OUTCOME::INSTALLED )
    {
        show( NOTICE::UPDATED, aResult.version );
    }
    else if( failed || aResult.gaveUp )
    {
        const bool again = staged == aResult.version && !aResult.gaveUp;

        m_failure = aResult;
        show( again ? NOTICE::RETRY : NOTICE::FAILED, aResult.version, aResult.message );
    }
    else if( staged && installs( *staged ) )
    {
        // From an earlier start, and the server may not get to confirm it; or the person said no to Windows, and knows
        show( NOTICE::READY, *staged );
    }

    const KICAD_SETTINGS* cfg = settings();

    if( m_byHand || ( cfg && cfg->m_KiCadUpdateCheck ) )
        check();
    else
        testFail( wxS( "the update check is turned off" ) );
}


void UPDATE_MANAGER::onAnswer( const std::optional<RELEASE>& aNewest, const wxString& aError )
{
    const bool byHand = std::exchange( m_byHand, false );

    if( !aNewest )
    {
        wxLogTrace( traceUpdate, wxS( "no answer about the newest release: %s" ), aError );

        // Nobody who did not ask needs to know: the next look is in an hour
        if( !testFail( wxS( "no answer about the newest release: " ) + aError ) && byHand )
            sayNoAnswer( aError );

        return;
    }

    m_newest = aNewest;
    m_lastCheck = wxDateTime::Now();

    KICAD_SETTINGS* cfg = settings();

    if( cfg )
        cfg->m_lastUpdateCheckTime = m_lastCheck.FormatISOCombined();

    const wxString version = aNewest->version;
    const wxString current = DESKTOP_UPDATE::CurrentVersion();

    testLog( wxString::Format( wxS( "check %s (this is %s)" ), version, current ) );

    const std::optional<wxString> staged = DESKTOP_UPDATE::StagedVersion();

    if( m_notice != NOTICE::UPDATED && IsNewerVersion( m_noticeVersion, version ) )
        hide();

    if( !IsNewerVersion( version, current ) )
    {
        if( testing() )
        {
            testLog( wxS( "current " ) + current );
            testQuit();
        }
        else if( byHand )
        {
            sayNewest();
        }

        return;
    }

    wxString   cannot;
    const bool here = canInstall( version, &cannot );
    const bool skipped = isSkipped( version );
    const bool gaveUp = m_failure.gaveUp && m_failure.version == version;

    if( staged == version && installs( version ) )
    {
        onReady( version );

        if( byHand )
            sayReady( version );
    }
    else if( here && isAutomatic() && !skipped && !gaveUp )
    {
        // Who asks whether there is something newer has not asked for it whatever the settings say, as Install does
        stage( version, false );
        m_awaited = byHand;

        if( byHand )
            sayDownloading( version );
    }
    else if( testFail( here ? wxString( wxS( "automatic updates are turned off" ) ) : cannot ) )
    {
        return;
    }
    else if( byHand )
    {
        sayAvailable( version );
    }
    else if( !skipped )
    {
        if( gaveUp )
            show( NOTICE::FAILED, version, m_failure.message );
        else
            show( NOTICE::AVAILABLE, version );
    }
}


void UPDATE_MANAGER::stage( const wxString& aVersion, bool aByHand )
{
    struct OUTCOME
    {
        bool     ready = false;
        wxString why;
    };

    auto outcome = std::make_shared<OUTCOME>();

    run(
            [outcome, aVersion, aByHand]( BACKGROUND_JOB_REPORTER& aReporter )
            {
                aReporter.Report( wxString::Format( _( "Downloading Junction %s" ), aVersion ) );
                outcome->ready = DESKTOP_UPDATE::Stage( aVersion, &aReporter, &outcome->why, aByHand );
            },
            [this, outcome, aVersion]()
            {
                onStaged( aVersion, outcome->ready, outcome->why );
            } );

    m_staging = aVersion;
    m_awaited = aByHand;
}


void UPDATE_MANAGER::onStaged( const wxString& aVersion, bool aReady, const wxString& aWhy )
{
    KICAD_SETTINGS* cfg = settings();

    m_staging.clear();

    if( aReady )
    {
        if( cfg )
            cfg->m_lastFailedUpdate.clear();

        onReady( aVersion );
        return;
    }

    wxLogTrace( traceUpdate, wxS( "Junction %s is not ready to install: %s" ), aVersion, aWhy );

    if( testFail( aWhy ) )
        return;

    // A laptop that is closed or a network that goes away stops downloads all the time, and the next try goes on from
    // there.  So the first time is no news, unless the person waits for it: it is tried again in an hour.
    const bool again = !cfg || cfg->m_lastFailedUpdate == aVersion;

    if( cfg )
        cfg->m_lastFailedUpdate = aVersion;

    if( m_awaited || again )
        show( NOTICE::FAILED, aVersion, aWhy );
    else
        m_lastCheck = wxDateTime();
}


void UPDATE_MANAGER::onReady( const wxString& aVersion )
{
    testLog( wxS( "staged " ) + aVersion );

    if( m_failure.version == aVersion )
        show( NOTICE::RETRY, aVersion, m_failure.message );
    else
        show( NOTICE::READY, aVersion );

    if( testing() )
    {
        // Not at once, so that the test can take a picture of the infobar
        m_dialog = [this]()
        {
            testAct();
        };
        m_dialogTimer.StartOnce( 3000 );
    }
}


// ------------------------------------------------------------------------------------------------- the links

void UPDATE_MANAGER::install( const wxString& aVersion )
{
    // A check that runs meanwhile could only find what is wanted here
    cancel();

    m_askedFor = aVersion;
    m_failure = DESKTOP_UPDATE::RESULT();

    if( isSkipped( aVersion ) )
        settings()->m_lastReceivedUpdate.clear();

    if( DESKTOP_UPDATE::StagedVersion() != aVersion )
        show( NOTICE::DOWNLOADING, aVersion );

    stage( aVersion, true );
}


void UPDATE_MANAGER::restartNow()
{
    // The release that is ready goes in now.  If a later one is on its way, it must not hold the quit up.
    const wxString later = m_staging;
    cancel();

    auto stay = [&]()
    {
        if( !later.IsEmpty() )
            check();
    };

    const std::optional<wxString> staged = DESKTOP_UPDATE::StagedVersion();

    if( !staged )
    {
        // Its files are gone, as after the caches were cleaned.  Quitting now would install nothing.
        if( !testFail( wxS( "the downloaded release is gone" ) ) )
            install( m_noticeVersion );

        return;
    }

    std::vector<wxString> others;

    {
        wxBusyCursor busy;
        others = DESKTOP_UPDATE::OtherProgramsOpen();
    }

    if( !others.empty() )
    {
        wxString names;

        for( const wxString& name : others )
            names += ( names.IsEmpty() ? wxS( "" ) : wxS( ", " ) ) + name;

        if( testFail( wxS( "other programs are open: " ) + names ) )
            return;

        KIDIALOG dlg( m_frame, wxString::Format( _( "Close these first: %s" ), names ), _( "Restart Now" ),
                      wxOK | wxICON_INFORMATION );
        dlg.SetExtendedMessage( wxString::Format( _( "They belong to this Junction, and %s cannot be installed while "
                                                     "they are open." ),
                                                  *staged ) );
        dlg.ShowModal();
        stay();
        return;
    }

    DESKTOP_UPDATE::SetRelaunch( true );

    // Unsaved work is asked about as on any quit
    if( m_frame->Close( false ) )
        return;

    DESKTOP_UPDATE::SetRelaunch( false );

    if( !testFail( wxS( "the quit was cancelled" ) ) )
        stay();
}


void UPDATE_MANAGER::skip( const wxString& aVersion )
{
    if( KICAD_SETTINGS* cfg = settings() )
        cfg->m_lastReceivedUpdate = aVersion;

    if( m_askedFor == aVersion )
        m_askedFor.clear();

    if( m_noticeVersion == aVersion )
        hide();
}


void UPDATE_MANAGER::openPage( const wxString& aUrl )
{
    if( !wxLaunchDefaultBrowser( aUrl, wxBROWSER_NEW_WINDOW ) )
        DisplayErrorMessage( m_frame, _( "Could not open your web browser." ), aUrl );
}


/// aUrl when it is a web address.  It comes from an answer over the network, and on Windows the call that opens a page
/// would also start a program it names.
static wxString webPage( const wxString& aUrl, const wxString& aOtherwise )
{
    return aUrl.StartsWith( wxS( "https://" ) ) ? aUrl : aOtherwise;
}


void UPDATE_MANAGER::openDetails( const wxString& aVersion )
{
    // The release's own page, or the list of every change when the server has not named that one
    const bool known = m_newest && m_newest->version == aVersion;

    openPage( webPage( known ? m_newest->detailsUrl : wxString(),
                       KICAD_COLLAB_PRODUCT_DOCS wxS( "/reference/changelog" ) ) );
}


void UPDATE_MANAGER::openDownload( const wxString& aVersion )
{
    const bool known = m_newest && m_newest->version == aVersion;

    openPage( webPage( known ? m_newest->downloadsUrl : wxString(),
                       KICAD_COLLAB_PRODUCT_SITE wxS( "/download/" ) + DESKTOP_UPDATE::Platform() ) );
}


// ------------------------------------------------------------------------------------------------- the infobar

void UPDATE_MANAGER::show( NOTICE aNotice, const wxString& aVersion, const wxString& aWhy )
{
    const bool same = m_notice == aNotice && m_noticeVersion == aVersion && m_noticeWhy == aWhy;

    m_notice = aNotice;
    m_noticeVersion = aVersion;
    m_noticeWhy = aWhy;

    // The daily check often finds what is already said
    if( !same || !barIsOurs() )
        placeBar();
}


void UPDATE_MANAGER::hide()
{
    m_notice = NOTICE::NONE;
    m_noticeVersion.clear();
    m_noticeWhy.clear();

    if( barIsOurs() )
        dismissBar();
}


void UPDATE_MANAGER::RefreshBar()
{
    if( barIsOurs() )
        placeBar();
}


void UPDATE_MANAGER::SettingsChanged()
{
    const bool automatic = isAutomatic();
    const bool turnedOn = automatic && !m_automatic;
    const bool ready = m_notice == NOTICE::READY || m_notice == NOTICE::RETRY;

    m_automatic = automatic;

    if( !m_staging.IsEmpty() && !automatic && m_askedFor != m_staging )
    {
        const wxString version = m_staging;

        cancel();
        show( NOTICE::AVAILABLE, version );
    }
    else if( ready && !installs( m_noticeVersion ) )
    {
        show( NOTICE::AVAILABLE, m_noticeVersion );
    }
    else if( turnedOn && !m_job )
    {
        check();
    }
}


wxString UPDATE_MANAGER::barText() const
{
    wxString text;

    switch( m_notice )
    {
    case NOTICE::NONE:
        break;

    case NOTICE::DOWNLOADING:
        text = wxString::Format( _( "Junction %s is downloading. You can keep working." ), m_noticeVersion );
        break;

    case NOTICE::READY:
        text = wxString::Format( _( "Junction %s is ready. It installs when you quit." ), m_noticeVersion );
#ifdef __WXMSW__
        text += wxS( " " ) + _( "Windows will ask for permission." );
#endif
        break;

    case NOTICE::RETRY:
        text = failureText( m_noticeVersion, m_noticeWhy ) + wxS( " " ) + _( "It tries again when you quit." );
        break;

    case NOTICE::FAILED:
        text = failureText( m_noticeVersion, m_noticeWhy );
        break;

    case NOTICE::AVAILABLE:
        text = wxString::Format( _( "Junction %s is out. You have %s." ), m_noticeVersion,
                                 DESKTOP_UPDATE::CurrentVersion() );
        break;

    case NOTICE::UPDATED:
        text = wxString::Format( _( "Junction was updated to %s." ), m_noticeVersion );
        break;
    }

    return text;
}


std::vector<UPDATE_MANAGER::LINK> UPDATE_MANAGER::barLinks()
{
    const wxString version = m_noticeVersion;

    const LINK restart = { _( "Restart Now" ), [this]() { restartNow(); } };
    const LINK details = { _( "What's New" ), [this, version]() { openDetails( version ); } };
    const LINK skipIt = { _( "Skip This Version" ), [this, version]() { skip( version ); } };
    const LINK getIt = { _( "Install" ), [this, version]() { install( version ); } };
    const LINK again = { _( "Try Again" ), [this, version]() { install( version ); } };
    const LINK download = { _( "Download" ), [this, version]() { openDownload( version ); } };

    const bool here = canInstall( version );

    switch( m_notice )
    {
    case NOTICE::NONE:
    case NOTICE::DOWNLOADING: return {};
    case NOTICE::READY:       return { restart, details };
    case NOTICE::RETRY:       return { restart, download };
    case NOTICE::AVAILABLE:   return { here ? getIt : download, details, skipIt };
    case NOTICE::UPDATED:     return { details };

    case NOTICE::FAILED:
        if( here )
            return { again, download, skipIt };

        return { download, skipIt };
    }

    return {};
}


wxStaticText* UPDATE_MANAGER::barLabel() const
{
    for( wxWindow* child : m_infoBar->GetChildren() )
    {
        if( wxStaticText* text = dynamic_cast<wxStaticText*>( child ) )
            return text;
    }

    return nullptr;
}


bool UPDATE_MANAGER::barIsOurs() const
{
    const wxStaticText* text = barLabel();

    return !m_barShown.IsEmpty() && text && text->GetLabelText() == m_barShown;
}


void UPDATE_MANAGER::placeBar()
{
    if( m_notice == NOTICE::NONE )
        return;

    // What another part of Junction says goes first, and onBarClosed() puts this one up after it
    if( m_infoBar->IsShown() && !barIsOurs() )
        return;

    m_barNarrow = false;
    fillBar();

    // The infobar is only as wide as the launcher, which is not much between the panes at its sides
    const int room = roomOnBar();

    if( room < m_infoBar->FromDIP( ROOM_FOR_TEXT ) )
    {
        m_barNarrow = true;
        fillBar();
        m_barLinks = roomOnBar() - room;
    }

    fitBar();
    testLog( wxS( "bar " ) + barText() );
}


void UPDATE_MANAGER::fillBar()
{
    // A link that is added while the infobar is shown makes it no wider than its contents
    if( m_infoBar->IsShown() )
        dismissBar();

    m_infoBar->RemoveAllButtons();

    std::vector<LINK>                       links = barLinks();
    std::vector<WX_INFOBAR::MENU_LINK_ITEM> menu;

    // A link's handler runs inside the infobar's own event, and most of them change the infobar
    for( const auto& [label, action] : links )
    {
        auto later = [this, action]()
        {
            post( action );
        };

        if( m_barNarrow && links.size() > 1 && label != links.front().first )
        {
            menu.emplace_back( label, later );
            continue;
        }

        m_infoBar->AddLink( label,
                            [later]( wxHyperlinkEvent& )
                            {
                                later();
                            } );
    }

    if( !menu.empty() )
        m_infoBar->AddMenuLink( _( "More" ), menu );

    m_infoBar->AddCloseButton();
    m_barHeight = m_infoBar->GetMinSize().y;
    putOnBar( barText() );
}


void UPDATE_MANAGER::putOnBar( const wxString& aText )
{
    const bool bad = m_notice == NOTICE::RETRY || m_notice == NOTICE::FAILED;

    // On macOS the infobar rolls in with an event loop of its own, which does not end while the window is covered by
    // another one.  This message comes by itself, often while the person works in an editor: it just appears.
    const wxShowEffect showEffect = m_infoBar->GetShowEffect();
    const wxShowEffect hideEffect = m_infoBar->GetHideEffect();

    m_infoBar->SetShowHideEffects( wxSHOW_EFFECT_NONE, wxSHOW_EFFECT_NONE );
    m_infoBar->ShowMessage( aText, bad ? wxICON_WARNING : wxICON_INFORMATION );
    m_infoBar->SetShowHideEffects( showEffect, hideEffect );
    m_barShown = aText;

    // It works out how high its lines are when the panel it shares with the launcher changes its size
    m_infoBar->GetParent()->SendSizeEvent();
}


/// The infobar does not break lines: a text that is too long loses its middle, or pushes the links off the end.  So the
/// lines are broken here, for the room there is beside the icon and the links.
void UPDATE_MANAGER::fitBar()
{
    if( !barIsOurs() || m_notice == NOTICE::NONE )
        return;

    const int room = roomOnBar();
    const int least = m_infoBar->FromDIP( ROOM_FOR_TEXT );

    if( m_barNarrow ? room - m_barLinks >= least : room < least )
    {
        placeBar();
        return;
    }

    const wxString lines = wrapText( barLabel(), barText(), std::max( room, m_infoBar->FromDIP( 80 ) ) );

    if( lines != m_barShown )
        putOnBar( lines );
}


/// How wide the text can be.
int UPDATE_MANAGER::roomOnBar() const
{
    wxSizer*           sizer = m_infoBar->GetSizer();
    const wxSizerItem* text = sizer->GetItem( barLabel(), true );
    const int          beside = sizer->CalcMin().x - ( text ? text->GetMinSizeWithBorder().x : 0 );

    return m_infoBar->GetParent()->GetClientSize().x - beside;
}


void UPDATE_MANAGER::dismissBar()
{
    const wxShowEffect showEffect = m_infoBar->GetShowEffect();
    const wxShowEffect hideEffect = m_infoBar->GetHideEffect();

    m_dismissing = true;
    m_infoBar->SetShowHideEffects( wxSHOW_EFFECT_NONE, wxSHOW_EFFECT_NONE );

    // Dismiss() does nothing in a window that is minimized
    if( m_infoBar->IsShownOnScreen() )
        m_infoBar->Dismiss();
    else
        m_infoBar->Hide();

    m_infoBar->SetShowHideEffects( showEffect, hideEffect );
    m_infoBar->SetMinSize( wxSize( wxDefaultCoord, m_barHeight ) );   // the next message may have fewer lines
    m_infoBar->GetParent()->Layout();
    m_dismissing = false;
    m_barShown.clear();
}


void UPDATE_MANAGER::onBarClosed()
{
    if( m_dismissing )
        return;

    if( barIsOurs() )
    {
        // The person closed it.  It comes back with the next daily check or start if it is still true.
        m_barShown.clear();
        m_notice = NOTICE::NONE;
    }
    else if( m_notice != NOTICE::NONE )
    {
        // Somebody else's message is gone, and ours waited for that
        post( [this]() { placeBar(); } );
    }
}


// ------------------------------------------------------------------------------------------------- the dialogs

void UPDATE_MANAGER::whenFree( std::function<void()> aDialog )
{
    for( wxWindow* window : wxTopLevelWindows )
    {
        const wxDialog* dialog = dynamic_cast<const wxDialog*>( window );

        if( dialog && dialog->IsShown() && dialog->IsModal() )
        {
            m_dialog = std::move( aDialog );
            m_dialogTimer.StartOnce( 500 );
            return;
        }
    }

    aDialog();
}


void UPDATE_MANAGER::sayNewest()
{
    whenFree(
            [this]()
            {
                KIDIALOG dlg( m_frame,
                              wxString::Format( _( "Junction %s is the newest version." ),
                                                DESKTOP_UPDATE::CurrentVersion() ),
                              _( "Check for Updates" ), wxOK | wxICON_INFORMATION );
                dlg.ShowModal();
            } );
}


void UPDATE_MANAGER::sayReady( const wxString& aVersion )
{
    whenFree(
            [this, aVersion, alive = m_alive]()
            {
                KIDIALOG dlg( m_frame, wxString::Format( _( "Junction %s is ready to install." ), aVersion ),
                              _( "Check for Updates" ), wxOK | wxCANCEL | wxICON_INFORMATION );
                wxString more = wxString::Format( _( "You have %s. The update installs when you quit Junction, or now "
                                                     "if you restart." ),
                                                  DESKTOP_UPDATE::CurrentVersion() );
#ifdef __WXMSW__
                more += wxS( " " ) + _( "Windows will ask for permission." );
#endif
                dlg.SetExtendedMessage( more );
                dlg.SetOKCancelLabels( _( "Restart Now" ), _( "Later" ) );

                if( dlg.ShowModal() == wxID_OK && *alive )
                    restartNow();
            } );
}


void UPDATE_MANAGER::sayDownloading( const wxString& aVersion )
{
    whenFree(
            [this, aVersion]()
            {
                KIDIALOG dlg( m_frame,
                              wxString::Format( _( "Junction %s is out. You have %s." ), aVersion,
                                                DESKTOP_UPDATE::CurrentVersion() ),
                              _( "Check for Updates" ), wxOK | wxICON_INFORMATION );
                dlg.SetExtendedMessage( _( "It is downloading now. You can keep working: it installs when you quit "
                                           "Junction." ) );
                dlg.ShowModal();
            } );
}


void UPDATE_MANAGER::sayAvailable( const wxString& aVersion )
{
    whenFree(
            [this, aVersion, alive = m_alive]()
            {
                wxString   why;
                const bool here = canInstall( aVersion, &why );
                wxString   more;

                if( !here && DESKTOP_UPDATE::CanInstallHere() )
                    more = why;   // it is not this copy's fault
                else if( !here )
                    more = wxString::Format( _( "This copy cannot update itself: %s" ), sentence( why ) );
                else if( m_failure.version == aVersion && !m_failure.message.IsEmpty() )
                    more = wxString::Format( _( "The last try failed: %s" ), sentence( m_failure.message ) );

                DIALOG_UPDATE_NOTICE dlg( m_frame, aVersion, more, here,
                                          [this, aVersion]()
                                          {
                                              openDetails( aVersion );
                                          } );

                const int answer = dlg.ShowModal();

                if( !*alive )
                    return;

                if( answer == wxID_NO )
                    skip( aVersion );
                else if( answer == wxID_YES && here )
                    install( aVersion );
                else if( answer == wxID_YES )
                    openDownload( aVersion );
            } );
}


void UPDATE_MANAGER::sayNoAnswer( const wxString& aError )
{
    whenFree(
            [this, aError]()
            {
                KIDIALOG dlg( m_frame, _( "Could not check for updates." ), _( "Check for Updates" ),
                              wxOK | wxICON_WARNING );
                dlg.SetExtendedMessage( aError );
                dlg.ShowModal();
            } );
}


// ------------------------------------------------------------------------------------------------- the unattended test

/*
 * JX_UPDATE_TEST=<log file> runs one update without a person (packaging/tests): the start wizard takes its defaults,
 * every step adds a line to the log, and once a release is ready the test clicks Restart Now, or with
 * JX_UPDATE_TEST_ACTION=later quits as a person would.  When there is nothing newer, as after the restart, it closes
 * Junction, and so it does after a line that starts with FAIL.  Nothing here opens a dialog.
 */

void UPDATE_MANAGER::testLog( const wxString& aLine ) const
{
    if( !testing() )
        return;

    wxFFile file( m_testLog, wxS( "a" ) );

    if( file.IsOpened() )
        file.Write( aLine + wxS( "\n" ) );
}


bool UPDATE_MANAGER::testFail( const wxString& aWhy )
{
    if( !testing() )
        return false;

    wxString why = aWhy;
    why.Replace( wxS( "\n" ), wxS( " " ) );

    testLog( wxS( "FAIL " ) + why );
    testQuit();
    return true;
}


void UPDATE_MANAGER::testQuit()
{
    post(
            [this]()
            {
                if( !m_frame->Close( false ) )
                {
                    testLog( wxS( "FAIL Junction did not close" ) );
                    m_frame->Close( true );
                }
            } );
}


void UPDATE_MANAGER::testAct()
{
    wxString action;

    if( wxGetEnv( wxS( "JX_UPDATE_TEST_ACTION" ), &action ) && action == wxS( "later" ) )
    {
        testLog( wxS( "action later" ) );
        testQuit();
        return;
    }

    for( wxWindow* child : m_infoBar->GetChildren() )
    {
        wxHyperlinkCtrl* link = dynamic_cast<wxHyperlinkCtrl*>( child );

        if( barIsOurs() && link && link->GetLabel() == _( "Restart Now" ) )
        {
            testLog( wxS( "action restart" ) );

            wxHyperlinkEvent click( link, link->GetId(), link->GetURL() );
            link->ProcessWindowEvent( click );
            return;
        }
    }

    testFail( wxS( "there is no Restart Now to click" ) );
}
