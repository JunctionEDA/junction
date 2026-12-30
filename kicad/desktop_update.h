/*
 * This program source code file is part of Junction, based on KiCad.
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

#include <wx/string.h>

#include <optional>
#include <string>
#include <vector>

class PROGRESS_REPORTER;
class wxWindow;

/**
 * Automatic updates of the desktop app itself.
 *
 * When the update check (update_manager.cpp) finds a newer release, Stage() asks junctioneda.com for that release's
 * file for this platform (GET /api/desktop/update), downloads it into <user cache>/desktop-update/<version> and has
 * junction-engine-host (tools/engine-host/src/update.rs) get it ready: the server's Ed25519 signature over the file's
 * size and SHA-256 must match a key built into the host, and the file must match; on macOS and Linux the new version
 * is then unpacked beside the old one and started once to see that it runs on this computer.  Nothing that fails is
 * ever installed, and all of this happens while Junction is open, so a failure costs the person nothing.
 *
 * The staged release goes in place when Junction quits (InstallOnExit()): junction-engine-host waits for this process
 * to end and swaps the two versions in one step (macOS, Linux), or runs the new installer into the same folder after
 * Windows' own permission prompt; then it opens Junction again when the person chose Restart Now.  It never installs
 * while another program of this installation is open.
 */
class DESKTOP_UPDATE
{
public:
    /// What the last install did, as far as the person needs to know.
    struct RESULT
    {
        enum class OUTCOME
        {
            NONE,      ///< nothing to say: no install ran, or it waited because Junction was still open
            INSTALLED, ///< this program is the release that was installed
            FAILED,    ///< it did not install; message says why
            DECLINED   ///< Windows was not given permission
        };

        OUTCOME  outcome = OUTCOME::NONE;
        wxString version;        ///< the release it was for
        wxString message;        ///< why it did not install: one short sentence
        bool     gaveUp = false; ///< it failed too often: it is not tried again by itself
    };

    /// "macos", "windows" or "linux".
    static wxString Platform();

    /// The version this program is (KICAD_COLLAB_PRODUCT_VERSION; JX_UPDATE_AS_VERSION pretends another, for tests).
    static wxString CurrentVersion();

    /// <user cache>/desktop-update: the staged release, its state and the install's log.
    static wxString Dir();

    /// aPath on junctioneda.com with what the server has to know of this program: its platform, processor and version.
    /// JX_UPDATE_SERVER names another server, for tests.
    static wxString ServerUrl( const wxString& aPath );

    /// The sentence in a server's answer that is an error ({"error": "..."}), or an empty string.
    static wxString ServerError( const std::string& aAnswer );

    /// Whether this copy of Junction can replace itself (a release install the person can write to, and a build with
    /// junction-engine-host).  aWhy says why not.
    static bool CanInstallHere( wxString* aWhy = nullptr );

    /// Called first thing at start-up.  When an install is under way, asks it to open Junction (with the arguments
    /// aArgs) once it is done and returns true: the caller then quits at once.
    static bool HandOverToInstall( const std::vector<wxString>& aArgs );

    /// Reads and clears what the last install left; call once per start, before the first Stage().  Any thread.
    static RESULT TakeLastResult();

    /// Downloads aVersion, checks it and gets it ready to install (blocking; runs on the update check's thread).  True
    /// when it is staged, now or from an earlier start.  aError says why not, a sentence for the person.  aByHand: the
    /// person asked for this version, so earlier failures are forgotten and it installs on quit whatever the setting.
    static bool Stage( const wxString& aVersion, PROGRESS_REPORTER* aReporter, wxString* aError, bool aByHand = false );

    /// What the server says is the newest release now, and whether it hands it out to install by itself.  A staged release
    /// that it has taken back, or does not hand out at the moment, is held back until it does again.  Any thread.
    static void Offered( const wxString& aVersion, bool aAutomatic );

    /// The staged version, when one is ready to install, newer than this program and not held back.
    static std::optional<wxString> StagedVersion();

    /// Whether the person asked for the staged version (Stage()'s aByHand, in this start or an earlier one).
    static bool StagedByHand();

    /// The other programs of this installation that are open (a second Junction window, a standalone editor), by name.
    /// An install waits until they are closed.
    static std::vector<wxString> OtherProgramsOpen();

    /// Restart Now: start Junction again after installing at exit.
    static void SetRelaunch( bool aRelaunch );

    /// Called as the project manager closes, once nothing can cancel the quit and while aWindow is still on screen
    /// (Windows shows its permission prompt over it).  Starts the install when a release is staged, no other program
    /// of this installation is open and the session is not ending.  aEnabled is the person's "install updates" setting;
    /// Restart Now and a release asked for by hand install regardless.  Returns whether an install started.
    static bool InstallOnExit( bool aEnabled, wxWindow* aWindow );
};
