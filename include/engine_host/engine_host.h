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

#include <kicommon.h>
#include <json_common.h>
#include <wx/string.h>

#include <memory>
#include <optional>
#include <vector>

class PROGRESS_REPORTER;
class wxProcess;

/**
 * The engine the desktop runs its checks and fills on.
 *
 * The desktop's own C++ is the engine it was built with.  The web editor runs the same C++ as two WebAssembly
 * modules (pcbnew/wasm_engine, eeschema/wasm_engine), and junctioneda.com offers the newest build of them as a
 * signed bundle.  When that bundle is newer than the desktop's own engine, the desktop fetches it at start-up
 * (ENGINE_UPDATER), checks it (signature, file hashes, interface numbers, a short self-test) and from then on runs
 * the engine work on it, through junction-engine-host (tools/engine-host, wasmtime), so an engine fix reaches the
 * desktop without a reinstall.  A bundle that fails is set aside and the desktop goes back to its own engine.
 *
 * The engine host never sees the disk: the engine's files live in the host's memory, and the host copies files in
 * and out only inside the folders it is given for one run.
 */
class KICOMMON_API ENGINE_BUNDLES
{
public:
    /// The interfaces this desktop's code speaks to the engines (ENGINE_ABI in pcbnew/wasm_engine/engine_main.cpp,
    /// SCH_ENGINE_ABI in eeschema/wasm_engine/sch_engine_main.cpp).  A bundle answering others is never used.
    static constexpr int BOARD_ABI = 5;
    static constexpr int SCHEMATIC_ABI = 1;

    struct BUNDLE
    {
        wxString dir;
        wxString version;
        wxString built;     ///< when the engines were built, ISO 8601 (UTC); orders bundles
    };

    /// When the engine this desktop was built from was built (server/vendor/junction-engine/build-meta.json).
    static wxString BuiltInEngineDate();

    /// <user cache>/engine: fetched bundles, the compiled-module cache and state.json.
    static wxString StateDir();

    /// junction-engine-host beside the running program, or empty when this build has none.
    static wxString HostExecutable();

    /// The fetched bundle the desktop runs its engine work on, when there is one, it is newer than the desktop's own
    /// engine, it has not failed, and the person has not asked for the built-in engine.  JX_ENGINE_BUNDLE names a
    /// bundle folder to use instead (for testing a build of the engines; it is not signature-checked).
    static std::optional<BUNDLE> Active();

    /// The fetched bundle installed, whether or not it is in use.
    static std::optional<BUNDLE> Installed();

    /// Whether the person lets newer engines replace the built-in one (Preferences > Common, on by default).
    static bool UseNewerEngines();
    static void SetUseNewerEngines( bool aUse );

    /// A bundle failed (would not start, stopped, answered wrongly): it is not used again, and the desktop goes
    /// back to its own engine.  Shown in Preferences.
    static void SetAside( const wxString& aVersion, const wxString& aWhy );

    /// The last reason a bundle was set aside, or empty.
    static wxString LastFailure();

    /// What Preferences and About say about the engine in use.
    static wxString Describe();

    /// Marks a freshly checked bundle folder as the one to use.
    static bool Install( const wxString& aStagingDir, const BUNDLE& aBundle, wxString* aError );

    /// Runs a program and waits for it, its output going to aLog; safe off the main thread.  The exit code, or -1
    /// when it could not be started.
    static long RunAndWait( const std::vector<wxString>& aArgv, const wxString& aLog );

    static nlohmann::json ReadState();
    static void           WriteState( const nlohmann::json& aState );
};


/**
 * One engine host process (junction-engine-host run): requests go in as JSON lines, answers come back one line
 * each (the native twins' protocol plus the host's fs_* requests, see tools/engine-host/src/main.rs).
 */
class KICOMMON_API ENGINE_HOST
{
public:
    /// aEngine: "board" or "schematic".
    explicit ENGINE_HOST( const wxString& aEngine );
    ~ENGINE_HOST();

    /**
     * Starts the host on a bundle.  aRead: folders the host may copy files in from; aWrite: folders it may copy
     * results into.  Neither may be a drive's root or the home folder (the host refuses those).
     */
    bool Start( const ENGINE_BUNDLES::BUNDLE& aBundle, const std::vector<wxString>& aRead,
                const std::vector<wxString>& aWrite, wxString* aError );

    /// Sends one request and waits for its answer.  The answer line is parsed as JSON when it is JSON; a bare
    /// number ("1") comes back as a number.  Fails when the host stops, the time limit passes (0 = none) or the
    /// person cancels through aReporter.
    std::optional<nlohmann::json> Request( const nlohmann::json& aCmd, wxString* aError,
                                           PROGRESS_REPORTER* aReporter = nullptr, int aTimeoutMs = 0 );

    void Stop();
    bool IsRunning() const { return m_pid != 0; }

    /// Whether the last failure was the engine stopping on its own (a crash in the bundle, not a bad request).
    bool EngineStopped() const { return m_engineStopped; }

private:
    bool readLine( std::string& aLine, wxString* aError, PROGRESS_REPORTER* aReporter, int aTimeoutMs );

    wxString   m_engine;
    wxProcess* m_process;
    long       m_pid;
    std::string m_pending;
    bool       m_engineStopped;
};


/**
 * Fetches a newer engine bundle at start-up: GET https://junctioneda.com/api/desktop/engine?abi=..&sch_abi=..&offer=2,
 * then the files, then `junction-engine-host selftest` (signature, hashes, interfaces, a DRC on a small board, and
 * both modules compiled into the cache so the first real run starts at once).  Runs on KiCad's thread pool.
 */
class KICOMMON_API ENGINE_UPDATER
{
public:
    /// Starts the check in the background, at most once per process.
    static void CheckInBackground();

    /// The check itself (blocking).  Returns a line for the log: what happened.
    static wxString CheckNow( PROGRESS_REPORTER* aReporter = nullptr );
};
