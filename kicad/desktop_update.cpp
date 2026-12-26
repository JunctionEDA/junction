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

#include "desktop_update.h"
#include "update_manager.h"

#include <collab/collab_product.h>
#include <engine_host/engine_host.h>
#include <json_common.h>
#include <kicad_curl/kicad_curl.h>
#include <kicad_curl/kicad_curl_easy.h>
#include <paths.h>
#include <progress_reporter.h>

#include <wx/dir.h>
#include <wx/filefn.h>
#include <wx/filename.h>
#include <wx/log.h>
#include <wx/stdpaths.h>
#include <wx/translation.h>
#include <wx/utils.h>

#include <atomic>
#include <fstream>
#include <mutex>
#include <sstream>

#ifdef _WIN32
#include <windows.h>
#else
#include <fcntl.h>
#include <spawn.h>
#include <unistd.h>
extern char** environ;
#endif

static const wxChar* traceUpdate = wxT( "JUNCTION_UPDATE" );

#define UPDATE_ENDPOINT "https://junctioneda.com/api/desktop/update"

/// A release file bigger than this is not downloaded, whatever the manifest says.
static const uint64_t MAX_RELEASE_SIZE = 2ull << 30;

/// An install that failed this many times is not tried again.
static const int MAX_ATTEMPTS = 2;

static std::mutex        s_mutex;
static std::atomic<bool> s_relaunch( false );


// ------------------------------------------------------------------------------------------------- state

static wxString statePath()
{
    return wxFileName( DESKTOP_UPDATE::Dir(), wxS( "state.json" ) ).GetFullPath();
}


static nlohmann::json readState()
{
    try
    {
        std::ifstream in( statePath().fn_str() );

        if( in.good() )
        {
            nlohmann::json j = nlohmann::json::parse( in );

            if( j.is_object() )
                return j;
        }
    }
    catch( ... )
    {
    }

    return nlohmann::json::object();
}


static void writeState( const nlohmann::json& aState )
{
    if( !wxFileName::DirExists( DESKTOP_UPDATE::Dir() ) )
        wxFileName::Mkdir( DESKTOP_UPDATE::Dir(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

    wxString tmp = statePath() + wxS( ".tmp" );

    {
        std::ofstream out( tmp.fn_str(), std::ios::trunc );
        out << aState.dump( 2 );
    }

    wxRenameFile( tmp, statePath(), true );
}


static wxString str( const nlohmann::json& aJson, const char* aKey )
{
    return wxString::FromUTF8( aJson.value( aKey, std::string() ) );
}


/// Removes everything in Dir() except what aKeep names.
static void clearDir( const std::vector<wxString>& aKeep = {} )
{
    wxDir dir( DESKTOP_UPDATE::Dir() );

    if( !dir.IsOpened() )
        return;

    std::vector<wxString> names;
    wxString              name;

    for( bool more = dir.GetFirst( &name ); more; more = dir.GetNext( &name ) )
        names.push_back( name );

    dir.Close();

    for( const wxString& n : names )
    {
        if( std::find( aKeep.begin(), aKeep.end(), n ) != aKeep.end() )
            continue;

        wxFileName fn( DESKTOP_UPDATE::Dir(), n );

        if( wxFileName::DirExists( fn.GetFullPath() ) )
            wxFileName::Rmdir( fn.GetFullPath(), wxPATH_RMDIR_RECURSIVE );
        else
            wxRemoveFile( fn.GetFullPath() );
    }
}


// ------------------------------------------------------------------------------------------------- where we are

wxString DESKTOP_UPDATE::Platform()
{
#if defined( __WXMSW__ )
    return wxS( "windows" );
#elif defined( __WXOSX__ )
    return wxS( "macos" );
#else
    return wxS( "linux" );
#endif
}


wxString DESKTOP_UPDATE::CurrentVersion()
{
    wxString v;

    if( wxGetEnv( wxS( "JX_UPDATE_AS_VERSION" ), &v ) && !v.IsEmpty() )
        return v;

    return KICAD_COLLAB_PRODUCT_VERSION;
}


wxString DESKTOP_UPDATE::Dir()
{
    wxFileName dir( PATHS::GetUserCachePath(), wxEmptyString );
    dir.AppendDir( wxS( "desktop-update" ) );
    return dir.GetPath();
}


/// What the install replaces: the app bundle (macOS), the folder holding usr/ (Linux), the installed junction.exe
/// (Windows).  Empty when this copy is not one an update can replace.
static wxString installTarget( wxString* aWhy )
{
    wxString exe = wxStandardPaths::Get().GetExecutablePath();

    auto why = [&]( const wxString& aText )
    {
        if( aWhy )
            *aWhy = aText;

        return wxString();
    };

#if defined( __WXOSX__ )
    int at = exe.Find( wxS( ".app/Contents/MacOS/" ) );

    if( at == wxNOT_FOUND )
        return why( _( "Junction is not running from an app bundle." ) );

    wxString app = exe.Left( at + 4 );

    if( !app.EndsWith( wxS( "/Junction.app" ) ) )
        return why( _( "This is a development build, not an installed Junction.app." ) );

    if( app.StartsWith( wxS( "/Volumes/" ) ) || app.Contains( wxS( "/AppTranslocation/" ) ) )
        return why( _( "Junction is running from its disk image.  Move it to Applications first." ) );

    wxString parent = wxFileName( app ).GetPath();

    if( access( parent.fn_str(), W_OK ) != 0 || access( app.fn_str(), W_OK ) != 0 )
        return why( wxString::Format( _( "%s cannot be changed by this account." ), app ) );

    return app;
#elif defined( __WXMSW__ )
    // <install folder>\bin\junction.exe, with the installer's uninstall.exe in <install folder>
    wxFileName fn( exe );
    wxFileName installDir( fn.GetPath(), wxEmptyString );
    installDir.RemoveLastDir();

    bool installed = fn.GetName().IsSameAs( wxS( "junction" ), false ) && fn.GetDirCount() > 0
                     && fn.GetDirs().Last().IsSameAs( wxS( "bin" ), false )
                     && wxFileName::FileExists( wxFileName( installDir.GetPath(), wxS( "uninstall.exe" ) ).GetFullPath() );

    if( !installed )
        return why( _( "This copy of Junction was not installed with the Junction installer." ) );

    return exe;
#else
    // <root>/usr/bin/Junction from the release tarball, which also has <root>/usr/lib/kicad-collab
    wxFileName fn( exe );
    const wxArrayString& dirs = fn.GetDirs();

    if( dirs.size() < 2 || dirs[dirs.size() - 1] != wxS( "bin" ) || dirs[dirs.size() - 2] != wxS( "usr" ) )
        return why( _( "This copy of Junction was not installed from the release tarball." ) );

    wxFileName usr( fn.GetPath(), wxEmptyString );
    usr.RemoveLastDir();
    wxFileName root = usr;
    root.RemoveLastDir();

    if( !wxFileName::DirExists( usr.GetPath() + wxS( "/lib/kicad-collab" ) ) )
        return why( _( "This copy of Junction was not installed from the release tarball." ) );

    if( root.GetPath().IsEmpty() || root.GetPath() == wxS( "/" ) )
        return why( _( "Junction is installed in the system's own folders." ) );

    if( access( root.GetPath().fn_str(), W_OK ) != 0 || access( usr.GetPath().fn_str(), W_OK ) != 0 )
        return why( wxString::Format( _( "%s cannot be changed by this account." ), root.GetPath() ) );

    return root.GetPath();
#endif
}


bool DESKTOP_UPDATE::CanInstallHere( wxString* aWhy )
{
    if( ENGINE_BUNDLES::HostExecutable().IsEmpty() )
    {
        if( aWhy )
            *aWhy = _( "This build has no junction-engine-host to check downloads with." );

        return false;
    }

    return !installTarget( aWhy ).IsEmpty();
}


// ------------------------------------------------------------------------------------------------- download

/// GET aUrl into aOut.  Stops past aLimit bytes.  Returns the HTTP status, 0 when the transfer failed.
static int fetch( const std::string& aUrl, std::ostream* aOut, PROGRESS_REPORTER* aReporter, uint64_t aLimit,
                  const char* aAccept, std::string* aError )
{
    bool tooBig = false;

    TRANSFER_CALLBACK callback = [&]( size_t dltotal, size_t dlnow, size_t, size_t )
    {
        if( ( dltotal > aLimit || dlnow > aLimit ) )
        {
            tooBig = true;
            return true;
        }

        if( aReporter )
        {
            if( dltotal > 1000 )
            {
                aReporter->SetCurrentProgress( dlnow / (double) dltotal );
                aReporter->Report( wxString::Format( _( "Downloading %lld/%lld MB" ), (long long) ( dlnow >> 20 ),
                                                     (long long) ( dltotal >> 20 ) ) );
            }

            return !aReporter->KeepRefreshing();
        }

        return false;
    };

    KICAD_CURL_EASY curl;
    curl.SetHeader( "Accept", aAccept );
    curl.SetOutputStream( aOut );
    curl.SetURL( aUrl );
    curl.SetFollowRedirects( true );
    curl.SetTransferCallback( callback, 250000L );
    curl.SetConnectTimeout( 30L );
    curl.SetStallTimeout( 1024L, 60L );   // a big file may take long, but not stall

    int code = curl.Perform();

    if( code != CURLE_OK )
    {
        if( aError )
            *aError = tooBig ? "too large" : curl.GetErrorText( code );

        return 0;
    }

    return curl.GetResponseStatusCode();
}


bool DESKTOP_UPDATE::Stage( const wxString& aVersion, PROGRESS_REPORTER* aReporter, wxString* aError )
{
    std::lock_guard<std::mutex> lock( s_mutex );

    auto fail = [&]( const wxString& aWhy )
    {
        if( aError )
            *aError = aWhy;

        wxLogTrace( traceUpdate, wxS( "update not staged: %s" ), aWhy );
        return false;
    };

    wxString why;

    if( !CanInstallHere( &why ) )
        return fail( why );

    nlohmann::json state = readState();

    if( str( state, "version" ) == aVersion && state.value( "attempts", 0 ) >= MAX_ATTEMPTS )
        return fail( wxString::Format( wxS( "installing %s failed %d times" ), aVersion, MAX_ATTEMPTS ) );

    if( str( state, "version" ) == aVersion && state.value( "ready", false )
        && wxFileName::FileExists( wxFileName( Dir(), str( state, "file" ) ).GetFullPath() ) )
    {
        return true;
    }

    // ---- what the server offers
    std::string query = "?platform=" + std::string( Platform().ToUTF8() );
    std::string url = UPDATE_ENDPOINT + query;
    wxString    base;

    if( wxGetEnv( wxS( "JX_UPDATE_SERVER" ), &base ) && !base.IsEmpty() )
        url = std::string( base.ToUTF8() ) + "/api/desktop/update" + query;

    std::stringstream body;
    std::string       err;
    int               status = fetch( url, &body, nullptr, 64 << 10, "application/json", &err );

    if( status != 200 )
        return fail( wxString::Format( wxS( "no update offered (%d %s)" ), status, err ) );

    std::string    manifestText, signature;
    nlohmann::json manifest;

    try
    {
        nlohmann::json offer = nlohmann::json::parse( body.str() );
        manifestText = offer.value( "manifest", std::string() );
        signature = offer.value( "signature", std::string() );
        manifest = nlohmann::json::parse( manifestText );
    }
    catch( ... )
    {
        return fail( wxS( "the update offer is not JSON" ) );
    }

    wxString version = str( manifest, "version" );
    wxString file = str( manifest, "file" );
    std::string fileUrl = manifest.value( "url", std::string() );
    uint64_t size = manifest.value( "size", (uint64_t) 0 );

    // The offer is the newest release; the check asked about the same one moments ago.
    if( version != aVersion )
        return fail( wxString::Format( wxS( "the server offers %s, not %s" ), version, aVersion ) );

    if( !UPDATE_MANAGER::IsNewerVersion( version, CurrentVersion() ) )
        return fail( wxS( "the offered version is not newer" ) );

    if( str( manifest, "platform" ) != Platform() )
        return fail( wxS( "the offer is for another platform" ) );

    if( file.IsEmpty() || file.find_first_of( wxS( "/\\:" ) ) != wxString::npos || file.StartsWith( wxS( "." ) )
        || file == wxS( "state.json" ) || file.StartsWith( wxS( "update." ) ) )
        return fail( wxS( "the offer names an unexpected file" ) );

    if( fileUrl.rfind( "https://", 0 ) != 0 && base.IsEmpty() )
        return fail( wxS( "the offered file is not on https" ) );

    if( size == 0 || size > MAX_RELEASE_SIZE )
        return fail( wxS( "the offered file has an unexpected size" ) );

    // ---- download into a clean folder
    clearDir();

    if( !wxFileName::DirExists( Dir() ) && !wxFileName::Mkdir( Dir(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
        return fail( wxS( "could not make " ) + Dir() );

    auto writeText = [&]( const wxString& aName, const std::string& aText )
    {
        std::ofstream f( wxFileName( Dir(), aName ).GetFullPath().fn_str(), std::ios::binary | std::ios::trunc );
        f << aText;
        return f.good();
    };

    if( !writeText( wxS( "update.json" ), manifestText ) || !writeText( wxS( "update.sig" ), signature + "\n" ) )
        return fail( wxS( "could not write the update manifest" ) );

    wxString target = wxFileName( Dir(), file ).GetFullPath();

    {
        std::ofstream out( target.fn_str(), std::ios::binary | std::ios::trunc );
        status = fetch( fileUrl, &out, aReporter, size, "application/octet-stream", &err );
        out.close();
    }

    if( status != 200 )
    {
        clearDir();
        return fail( wxString::Format( wxS( "download of %s failed (%d %s)" ), file, status, err ) );
    }

    // ---- the check: signature, size and SHA-256, by the host (tools/engine-host/src/update.rs)
    if( aReporter )
        aReporter->Report( _( "Checking the download" ) );

    wxString log = wxFileName( Dir(), wxS( "verify.log" ) ).GetFullPath();
    long     rc = ENGINE_BUNDLES::RunAndWait( { ENGINE_BUNDLES::HostExecutable(), wxS( "verify-update" ), Dir(),
                                                wxS( "--platform" ), Platform() },
                                              log );

    if( rc != 0 )
    {
        wxString text;
        std::ifstream in( log.fn_str() );
        std::string   line;

        if( std::getline( in, line ) )
            text = wxString::FromUTF8( line );

        wxRemoveFile( target );
        return fail( wxString::Format( wxS( "the download did not pass the check (%ld): %s" ), rc, text ) );
    }

    nlohmann::json ready = { { "version", std::string( version.ToUTF8() ) },
                             { "file", std::string( file.ToUTF8() ) },
                             { "ready", true },
                             { "attempts", str( state, "version" ) == version ? state.value( "attempts", 0 ) : 0 } };
    writeState( ready );
    wxLogTrace( traceUpdate, wxS( "Junction %s staged in %s" ), version, Dir() );
    return true;
}


std::optional<wxString> DESKTOP_UPDATE::StagedVersion()
{
    std::lock_guard<std::mutex> lock( s_mutex );
    nlohmann::json              state = readState();
    wxString                    version = str( state, "version" );

    if( !state.value( "ready", false ) || state.value( "attempts", 0 ) >= MAX_ATTEMPTS
        || !UPDATE_MANAGER::IsNewerVersion( version, CurrentVersion() )
        || !wxFileName::FileExists( wxFileName( Dir(), str( state, "file" ) ).GetFullPath() ) )
    {
        return std::nullopt;
    }

    return version;
}


void DESKTOP_UPDATE::Tidy()
{
    std::lock_guard<std::mutex> lock( s_mutex );
    nlohmann::json              state = readState();
    wxString                    version = str( state, "version" );

    if( version.IsEmpty() )
        return;

    wxString result;
    {
        std::ifstream in( wxFileName( Dir(), wxS( "result.txt" ) ).GetFullPath().fn_str() );
        std::string   line;

        if( std::getline( in, line ) )
            result = wxString::FromUTF8( line ).Trim();
    }

    if( !UPDATE_MANAGER::IsNewerVersion( version, CurrentVersion() ) )
    {
        // installed (or overtaken): nothing staged is needed any more
        wxLogTrace( traceUpdate, wxS( "update to %s done (%s); clearing %s" ), version, result, Dir() );
        clearDir();
        return;
    }

    if( !result.IsEmpty() && result != wxS( "ok" ) )
    {
        state["last_error"] = std::string( result.ToUTF8() );
        writeState( state );
        wxRemoveFile( wxFileName( Dir(), wxS( "result.txt" ) ).GetFullPath() );
        wxLogTrace( traceUpdate, wxS( "the install of %s failed: %s" ), version, result );
    }
}


void DESKTOP_UPDATE::SetRelaunch( bool aRelaunch )
{
    s_relaunch = aRelaunch;
}


// ------------------------------------------------------------------------------------------------- install

static const char* MAC_SCRIPT = R"SH(#!/bin/sh
# Junction's update: waits for Junction to quit, then puts the app from the disk image in its place.
pid="$1"; dmg="$2"; app="$3"; relaunch="$4"; result="$5"
mnt=""; new="$app.update-new"; old="$app.update-old"
fail() {
  echo "$1" > "$result"
  [ -n "$mnt" ] && { hdiutil detach "$mnt" -quiet -force; rmdir "$mnt" 2>/dev/null; }
  rm -rf "$new"
  [ "$relaunch" = 1 ] && [ -d "$app" ] && open "$app"
  exit 1
}
i=0
while kill -0 "$pid" 2>/dev/null; do
  sleep 0.5; i=$((i + 1)); [ $i -gt 1200 ] && fail "Junction did not quit"
done
mnt=$(mktemp -d "${TMPDIR:-/tmp}/junction-update.XXXXXX") || fail "no temporary folder"
hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$mnt" "$dmg" >/dev/null || { rmdir "$mnt"; mnt=""; fail "could not open the disk image"; }
src=$(ls -d "$mnt"/*.app 2>/dev/null | head -n 1)
[ -n "$src" ] && [ -d "$src" ] || fail "the disk image has no app"
rm -rf "$new" "$old"
ditto "$src" "$new" || fail "could not copy the new app"
hdiutil detach "$mnt" -quiet || hdiutil detach "$mnt" -quiet -force; rmdir "$mnt" 2>/dev/null; mnt=""
xattr -dr com.apple.quarantine "$new" 2>/dev/null
codesign --verify --deep --strict "$new" 2>/dev/null || fail "the new app's code signature does not check"
mv "$app" "$old" || fail "could not move the old app aside"
mv "$new" "$app" || { mv "$old" "$app"; fail "could not put the new app in place"; }
rm -rf "$old"
touch "$app"
echo ok > "$result"
[ "$relaunch" = 1 ] && open "$app"
exit 0
)SH";


static const char* LINUX_SCRIPT = R"SH(#!/bin/sh
# Junction's update: waits for Junction to quit, then puts the tarball's usr folder in place of the running one.
pid="$1"; tgz="$2"; root="$3"; relaunch="$4"; result="$5"
tmp="$root/.junction-update"
fail() {
  echo "$1" > "$result"
  rm -rf "$tmp"
  [ "$relaunch" = 1 ] && [ -x "$root/usr/bin/junction" ] && { nohup "$root/usr/bin/junction" >/dev/null 2>&1 </dev/null & }
  exit 1
}
i=0
while kill -0 "$pid" 2>/dev/null; do
  sleep 0.5; i=$((i + 1)); [ $i -gt 1200 ] && fail "Junction did not quit"
done
rm -rf "$tmp" "$root/usr.update-old"
mkdir -p "$tmp" || fail "could not make $tmp"
tar -xzf "$tgz" -C "$tmp" || fail "could not unpack the release"
[ -x "$tmp/usr/bin/junction" ] || fail "the release has no usr/bin/junction"
mv "$root/usr" "$root/usr.update-old" || fail "could not move the old version aside"
mv "$tmp/usr" "$root/usr" || { mv "$root/usr.update-old" "$root/usr"; fail "could not put the new version in place"; }
rm -rf "$root/usr.update-old" "$tmp"
echo ok > "$result"
[ "$relaunch" = 1 ] && { nohup "$root/usr/bin/junction" >/dev/null 2>&1 </dev/null & }
exit 0
)SH";


static const char* WINDOWS_SCRIPT = R"PS(# Junction's update: waits for Junction to quit, then runs the new installer silently into the same folder.
param([int]$WaitPid, [string]$Installer, [string]$Exe, [int]$Relaunch, [string]$Result)
try { Wait-Process -Id $WaitPid -Timeout 600 -ErrorAction Stop } catch {}
$code = -1
try {
  $p = Start-Process -FilePath $Installer -ArgumentList '/S' -Verb RunAs -Wait -PassThru
  $code = $p.ExitCode
} catch {
  Set-Content -Path $Result -Value "the installer did not run: $($_.Exception.Message)"
  if ($Relaunch -eq 1) { Start-Process -FilePath $Exe }
  exit 1
}
if ($code -eq 0) { Set-Content -Path $Result -Value 'ok' } else { Set-Content -Path $Result -Value "the installer stopped with $code" }
if ($Relaunch -eq 1) { Start-Process -FilePath $Exe }
)PS";


/// Starts aArgv without waiting, in its own process group, with its output in aLog; it outlives this process.
static bool spawnDetached( const std::vector<wxString>& aArgv, const wxString& aLog )
{
#ifdef _WIN32
    wxString cmd;

    for( const wxString& a : aArgv )
        cmd << ( cmd.IsEmpty() ? wxS( "" ) : wxS( " " ) ) << wxS( "\"" ) << a << wxS( "\"" );

    SECURITY_ATTRIBUTES sa = { sizeof( sa ), nullptr, TRUE };
    HANDLE log = CreateFileW( aLog.wc_str(), GENERIC_WRITE, FILE_SHARE_READ, &sa, CREATE_ALWAYS,
                              FILE_ATTRIBUTE_NORMAL, nullptr );
    STARTUPINFOW si = {};
    si.cb = sizeof( si );

    if( log != INVALID_HANDLE_VALUE )
    {
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdOutput = log;
        si.hStdError = log;
    }

    PROCESS_INFORMATION pi = {};
    std::wstring        line = cmd.ToStdWstring();
    BOOL ok = CreateProcessW( nullptr, line.data(), nullptr, nullptr, log != INVALID_HANDLE_VALUE,
                              CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB, nullptr,
                              nullptr, &si, &pi );

    if( !ok )   // a job that does not allow breaking away
        ok = CreateProcessW( nullptr, line.data(), nullptr, nullptr, log != INVALID_HANDLE_VALUE,
                             CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP, nullptr, nullptr, &si, &pi );

    if( log != INVALID_HANDLE_VALUE )
        CloseHandle( log );

    if( !ok )
        return false;

    CloseHandle( pi.hProcess );
    CloseHandle( pi.hThread );
    return true;
#else
    std::vector<std::string> args;

    for( const wxString& a : aArgv )
        args.emplace_back( a.fn_str() );

    std::vector<char*> argv;

    for( std::string& a : args )
        argv.push_back( a.data() );

    argv.push_back( nullptr );

    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init( &actions );
    std::string logPath( aLog.fn_str() );
    posix_spawn_file_actions_addopen( &actions, 0, "/dev/null", O_RDONLY, 0 );
    posix_spawn_file_actions_addopen( &actions, 1, logPath.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644 );
    posix_spawn_file_actions_adddup2( &actions, 1, 2 );

    posix_spawnattr_t attr;
    posix_spawnattr_init( &attr );
    posix_spawnattr_setflags( &attr, POSIX_SPAWN_SETPGROUP );
    posix_spawnattr_setpgroup( &attr, 0 );

    pid_t pid = 0;
    int   err = posix_spawn( &pid, argv[0], &actions, &attr, argv.data(), environ );
    posix_spawn_file_actions_destroy( &actions );
    posix_spawnattr_destroy( &attr );

    return err == 0;
#endif
}


bool DESKTOP_UPDATE::InstallOnExit( bool aEnabled )
{
    if( !aEnabled )
        return false;

    std::optional<wxString> version = StagedVersion();

    if( !version )
        return false;

    wxString target = installTarget( nullptr );

    if( target.IsEmpty() )
        return false;

    std::lock_guard<std::mutex> lock( s_mutex );
    nlohmann::json              state = readState();
    wxString                    file = wxFileName( Dir(), str( state, "file" ) ).GetFullPath();
    wxString                    result = wxFileName( Dir(), wxS( "result.txt" ) ).GetFullPath();
    wxString                    log = wxFileName( Dir(), wxS( "install.log" ) ).GetFullPath();
    wxString                    pid = wxString::Format( wxS( "%lu" ), wxGetProcessId() );
    wxString                    relaunch = s_relaunch ? wxS( "1" ) : wxS( "0" );

    wxRemoveFile( result );

#if defined( __WXMSW__ )
    wxString script = wxFileName( Dir(), wxS( "install.ps1" ) ).GetFullPath();
    const char* text = WINDOWS_SCRIPT;
#elif defined( __WXOSX__ )
    wxString script = wxFileName( Dir(), wxS( "install.sh" ) ).GetFullPath();
    const char* text = MAC_SCRIPT;
#else
    wxString script = wxFileName( Dir(), wxS( "install.sh" ) ).GetFullPath();
    const char* text = LINUX_SCRIPT;
#endif

    {
        std::ofstream out( script.fn_str(), std::ios::binary | std::ios::trunc );
        out << text;

        if( !out.good() )
            return false;
    }

    std::vector<wxString> argv;

#if defined( __WXMSW__ )
    wxString ps;
    wxGetEnv( wxS( "SystemRoot" ), &ps );
    ps = ( ps.IsEmpty() ? wxString( wxS( "C:\\Windows" ) ) : ps )
         + wxS( "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" );
    argv = { ps, wxS( "-NoProfile" ), wxS( "-NonInteractive" ), wxS( "-ExecutionPolicy" ), wxS( "Bypass" ),
             wxS( "-WindowStyle" ), wxS( "Hidden" ), wxS( "-File" ), script, wxS( "-WaitPid" ), pid,
             wxS( "-Installer" ), file, wxS( "-Exe" ), target, wxS( "-Relaunch" ), relaunch, wxS( "-Result" ),
             result };
#else
    argv = { wxS( "/bin/sh" ), script, pid, file, target, relaunch, result };
#endif

    // counted before it runs: an install that kills the script still counts as a try
    state["attempts"] = state.value( "attempts", 0 ) + 1;
    writeState( state );

    bool started = spawnDetached( argv, log );
    wxLogTrace( traceUpdate, wxS( "install of %s into %s %s" ), *version, target,
                started ? wxS( "started" ) : wxS( "did not start" ) );
    return started;
}
