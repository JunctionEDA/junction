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

class PROGRESS_REPORTER;

/**
 * Automatic updates of the desktop app itself.
 *
 * When the update check (update_manager.cpp) finds a newer release, Stage() asks junctioneda.com for that release's
 * file for this platform (GET /api/desktop/update), downloads it into <user cache>/desktop-update and has
 * junction-engine-host check it: the server's Ed25519 signature over the file's size and SHA-256 must match a key
 * built into the host, and the file must match.  Nothing that fails the check is ever run.
 *
 * The staged release is installed when Junction quits (InstallOnExit()): a small script waits for this process to
 * end, then puts the new version in place (macOS: the app from the disk image replaces the running Junction.app;
 * Windows: the installer runs silently into the same folder, after the system's administrator prompt; Linux: the
 * tarball's usr folder replaces the running one), and starts Junction again when the person chose Restart Now.
 * An install that fails twice is not tried again: the person gets the usual "new version" notice instead.
 */
class DESKTOP_UPDATE
{
public:
    /// "macos", "windows" or "linux".
    static wxString Platform();

    /// The version this program is (KICAD_COLLAB_PRODUCT_VERSION; JX_UPDATE_AS_VERSION pretends another, for tests).
    static wxString CurrentVersion();

    /// <user cache>/desktop-update: the staged release, its manifest, the install script and its log.
    static wxString Dir();

    /// Whether this copy of Junction can replace itself (a release install the person can write to, and a build with
    /// junction-engine-host).  aWhy says why not.
    static bool CanInstallHere( wxString* aWhy = nullptr );

    /// Downloads and checks aVersion (blocking; runs on the update check's thread).  True when it is staged, now or
    /// from an earlier start.  aError says why not.
    static bool Stage( const wxString& aVersion, PROGRESS_REPORTER* aReporter, wxString* aError );

    /// The staged version, when one is ready to install and newer than this program.
    static std::optional<wxString> StagedVersion();

    /// Clears what an earlier install left: the staged release once this program is that version (or newer).
    static void Tidy();

    /// Restart Now: start Junction again after installing at exit.
    static void SetRelaunch( bool aRelaunch );

    /// Called as Junction quits: starts the install script when a release is staged and aEnabled (the person's
    /// "install updates automatically" setting).  Returns whether it started.
    static bool InstallOnExit( bool aEnabled );
};
