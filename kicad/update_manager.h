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

#ifndef UPDATE_MANAGER_H
#define UPDATE_MANAGER_H

#include "desktop_update.h"

#include <wx/datetime.h>
#include <wx/string.h>
#include <wx/timer.h>

#include <functional>
#include <future>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

class BACKGROUND_JOB_REPORTER;
class KICAD_SETTINGS;
class WX_INFOBAR;
class wxFrame;
class wxStaticText;
struct BACKGROUND_JOB;

/**
 * Keeps Junction up to date, as far as the person sees it.
 *
 * Asks junctioneda.com for the newest release once the project manager is on screen and once a day after that, has it
 * downloaded and made ready (DESKTOP_UPDATE), and says what there is to say on the project manager's infobar, where it
 * interrupts nothing.  Help > Check for Updates... asks at once and always answers, with a dialog.
 *
 * Requests and downloads run on a thread of their own, one at a time.  That thread only works and hands its result
 * over with post(); every decision and every member belongs to the UI thread.
 */
class UPDATE_MANAGER
{
public:
    /// The newest release, as junctioneda.com names it.
    struct RELEASE
    {
        wxString version;
        wxString detailsUrl;
        wxString downloadsUrl;
        bool     automatic = true;   ///< it is handed out to install by itself: false while updates are paused
    };

    UPDATE_MANAGER( wxFrame* aFrame, WX_INFOBAR* aInfoBar );
    ~UPDATE_MANAGER();

    /// Says what the last install did, then checks now and every day the window stays open.  Call it once the frame is
    /// on screen.
    void Start();

    /// Help > Check for Updates...: answers with a dialog, also about a version the person skipped.  A check that is
    /// already running gives the answer.
    void CheckByHand();

    /// The window closes: gives up the check or download that is running, which takes a moment, and says and does
    /// nothing any more.
    void Stop();

    /// Whether a release that is ready goes in place when Junction quits without the person having asked for it.
    bool InstallsByItself() const;

    /// The person changed the settings, or the language: the message on the infobar has to stay true.
    void SettingsChanged();
    void RefreshBar();

    /// True when aOffered ("2.2.0", "v2.2.0") is a later version than aCurrent.
    static bool IsNewerVersion( const wxString& aOffered, const wxString& aCurrent );

private:
    /// What the infobar says.  There is one message at a time: a newer one replaces the one before.
    enum class NOTICE
    {
        NONE,
        DOWNLOADING, ///< the person asked for it: it is on its way
        READY,       ///< it installs when Junction quits
        RETRY,       ///< as READY, but the last try failed
        FAILED,      ///< it could not be downloaded or installed, and is not tried again by itself
        AVAILABLE,   ///< it is out, and does not install by itself here
        UPDATED      ///< this is the first start of a new version
    };

    /// A link on the infobar and what it does.
    using LINK = std::pair<wxString, std::function<void()>>;

    /// Whether aVersion, once it is ready, installs when Junction quits.
    bool installs( const wxString& aVersion ) const;

    void check();
    void onLastResult( const DESKTOP_UPDATE::RESULT& aResult );
    void onAnswer( const std::optional<RELEASE>& aNewest, const wxString& aError );

    /// Whether this copy can install aVersion by itself, and why not.
    bool canInstall( const wxString& aVersion, wxString* aWhy = nullptr ) const;

    /// Downloads aVersion in the background.  aByHand: the person chose Install for it, so it installs whatever the
    /// settings say.
    void stage( const wxString& aVersion, bool aByHand );
    void onStaged( const wxString& aVersion, bool aReady, const wxString& aWhy );
    void onReady( const wxString& aVersion );

    /// The links and the dialogs' buttons.
    void install( const wxString& aVersion );
    void restartNow();
    void skip( const wxString& aVersion );
    void openDetails( const wxString& aVersion );
    void openDownload( const wxString& aVersion );
    void openPage( const wxString& aUrl );

    /// The answers to a check by hand.
    void sayNewest();
    void sayReady( const wxString& aVersion );
    void sayDownloading( const wxString& aVersion );
    void sayAvailable( const wxString& aVersion );
    void sayNoAnswer( const wxString& aError );

    void              show( NOTICE aNotice, const wxString& aVersion, const wxString& aWhy = wxEmptyString );
    void              hide();
    void              placeBar();
    void              fillBar();
    void              putOnBar( const wxString& aText );
    void              fitBar();
    int               roomOnBar() const;
    void              dismissBar();
    void              onBarClosed();
    wxString          barText() const;
    std::vector<LINK> barLinks();

    /// Whether the message on the infobar is ours: other parts of Junction put theirs over it without asking.
    bool          barIsOurs() const;
    wxStaticText* barLabel() const;

    /// Runs aWork on the update thread, then aThen on the UI thread unless cancel() came first.
    void run( std::function<void( BACKGROUND_JOB_REPORTER& )> aWork, std::function<void()> aThen );
    void cancel();
    void endJob();

    /// Runs aWork from the event loop, if this object is still there.  Any thread.
    void post( std::function<void()> aWork );

    /// Runs aDialog once no other dialog is open.
    void whenFree( std::function<void()> aDialog );

    void onTimer();

    /// The unattended test (JX_UPDATE_TEST=<log file>): see update_manager.cpp.
    bool testing() const { return !m_testLog.IsEmpty(); }
    void testLog( const wxString& aLine ) const;
    bool testFail( const wxString& aWhy );   ///< false when this is no test
    void testQuit();
    void testAct();

private:
    wxFrame*              m_frame;
    WX_INFOBAR*           m_infoBar;
    std::shared_ptr<bool> m_alive;      ///< false once the window closes: what is still queued then does nothing

    std::shared_ptr<BACKGROUND_JOB> m_job;       ///< the running task in the status bar; null when there is none
    std::future<void>               m_task;
    int                             m_run = 0;   ///< counts the tasks: the result of one that was given up is dropped

    wxTimer               m_timer;       ///< looks every hour whether a day has passed
    wxTimer               m_dialogTimer; ///< looks whether the dialog that is in the way has gone
    std::function<void()> m_dialog;      ///< ... for this one
    wxDateTime            m_lastCheck;   ///< the last time the server answered

    bool                   m_automatic = true;  ///< the settings as they were: updates install by themselves
    bool                   m_byHand = false;    ///< the person waits for the answer
    std::optional<RELEASE> m_newest;            ///< the server's last answer
    wxString               m_staging;           ///< the version that is being downloaded
    bool                   m_awaited = false;   ///< ... and the person knows of it
    wxString               m_askedFor;          ///< the version the person chose Install for
    DESKTOP_UPDATE::RESULT m_failure;           ///< the last install, when it failed

    NOTICE   m_notice = NOTICE::NONE;
    wxString m_noticeVersion;
    wxString m_noticeWhy;
    wxString m_barShown;           ///< our text on the infobar, broken into lines; empty when it is not there
    bool     m_barNarrow = false;  ///< all links but the first are in a menu
    int      m_barLinks = 0;       ///< how much wider the infobar has to be to have them all beside the text
    int      m_barHeight = -1;     ///< the infobar's least height before that
    bool     m_dismissing = false; ///< we take the message off ourselves

    wxString m_testLog;
};

#endif
