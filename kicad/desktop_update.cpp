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

// Before anything of wx: on Windows curl needs winsock2.h, which has to come before windows.h.
#include <kicad_curl/kicad_curl.h>
#include <kicad_curl/kicad_curl_easy.h>

#include "desktop_update.h"
#include "update_manager.h"

#include <collab/collab_product.h>
#include <engine_host/engine_host.h>
#include <json_common.h>
#include <kiplatform/io.h>
#include <paths.h>
#include <progress_reporter.h>

#include <wx/filename.h>
#include <wx/log.h>
#include <wx/stdpaths.h>
#include <wx/translation.h>
#include <wx/utils.h>
#include <wx/window.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <functional>
#include <sstream>
#include <thread>

#ifdef __WXMSW__
#include <pgm_base.h>
#include <wx/evtloop.h>
#include <windows.h>
#else
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

#ifdef __WXOSX__
#include <CoreFoundation/CoreFoundation.h>
#include <crt_externs.h>
#include <sys/mount.h>
#include <sys/param.h>
#elif !defined( __WXMSW__ )
extern char** environ;
#endif

using FILE_LOCK = KIPLATFORM::IO::FILE_LOCK;

static const wxChar* traceUpdate = wxT( "JUNCTION_UPDATE" );

// What is in Dir(), beside a folder for each version.  The locks count only while a process holds them: the files stay.
static const wxChar* STATE_JSON = wxT( "state.json" );     ///< what is staged and how its installs went
static const wxChar* STATE_LOCK = wxT( "state.lock" );     ///< held while state.json is changed
static const wxChar* STAGE_LOCK = wxT( "stage.lock" );     ///< held by the Junction that downloads
static const wxChar* INSTALL_LOCK = wxT( "install.lock" ); ///< held by the helper while it installs
static const wxChar* INSTALL_LOG = wxT( "install.log" );   ///< what the helper did
static const wxChar* RESULT_JSON = wxT( "result.json" );   ///< how that ended
static const wxChar* RELAUNCH = wxT( "relaunch" );         ///< asks the helper to open Junction when it is done
static const wxChar* HOST_COPY = wxT( "junction-engine-host.exe" ); ///< Windows: the helper that installs

/// A release file bigger than this is not downloaded, whatever the manifest says.
static const uint64_t MAX_RELEASE_SIZE = 2ull << 30;

/// An install that failed or was cut short (the computer went off) this often is not tried again by itself.
static const int MAX_FAILED = 2;
static const int MAX_INTERRUPTED = 4;

/// Nor is a release that could not be got ready this often: every try may be a whole download.
static const int MAX_TROUBLE = 2;

/// How often everything that waits looks whether it should stop.  Quitting waits for it.
static const int POLL_MS = 100;

static std::atomic<bool> s_relaunch( false );
static std::atomic<int>  s_staging( 0 );        ///< how many in this process have stage.lock or wait for it
static std::atomic<bool> s_installing( false ); ///< this process is quitting and has handed the release to the helper


namespace
{

/// Around stage.lock, so that the quit can tell this process's hold on it from another Junction's.
struct STAGING
{
    STAGING() { s_staging++; }
    ~STAGING() { s_staging--; }
};


/// Why Stage() did not get there, a sentence for the person.  Thrown by its steps.
struct NOT_STAGED
{
    wxString why;
};


/**
 * The environment this program was started with.  Junction puts its own folders into it as it starts (PATH, the KICAD*
 * variables); the helper hands its environment on to the version it opens, which must not find the old one's in it.
 */
struct ENVIRONMENT
{
    ENVIRONMENT()
    {
#ifdef __WXMSW__
        if( wchar_t* strings = GetEnvironmentStringsW() )
        {
            const wchar_t* end = strings;

            while( *end )
                end += wcslen( end ) + 1;

            m_block.assign( static_cast<const wchar_t*>( strings ), end );
            FreeEnvironmentStringsW( strings );
        }

        m_block.push_back( L'\0' );
        m_block.push_back( L'\0' );
#else
#ifdef __WXOSX__
        char** strings = *_NSGetEnviron();
#else
        char** strings = environ;
#endif
        for( ; strings && *strings; strings++ )
            m_strings.emplace_back( *strings );
#endif
    }

#ifdef __WXMSW__
    std::vector<wchar_t> m_block; ///< "A=1\0B=2\0\0", as CreateProcessW() takes it
#else
    std::vector<std::string> m_strings;
#endif
};

} // namespace

// At static initialisation, before main() can change any of it
static const ENVIRONMENT s_environment;


// ------------------------------------------------------------------------------------------------- files

static void sleepMs( int aMs )
{
    std::this_thread::sleep_for( std::chrono::milliseconds( aMs ) );
}


static std::filesystem::path fsPath( const wxString& aPath )
{
#ifdef __WXMSW__
    return std::filesystem::path( aPath.ToStdWstring() );
#else
    return std::filesystem::path( std::string( aPath.fn_str() ) );
#endif
}


static std::string utf8( const wxString& aText )
{
    return std::string( aText.utf8_str() );
}


static wxString inDir( const wxString& aName )
{
    return wxFileName( DESKTOP_UPDATE::Dir(), aName ).GetFullPath();
}


/// A file of a version's own folder.
static wxString inVersion( const wxString& aVersion, const wxString& aName )
{
    return wxFileName( inDir( aVersion ), aName ).GetFullPath();
}


// These and the ones below are std::filesystem's rather than wx's, because wx shows a message for every failure, and
// these are files the person knows nothing of.
static bool pathExists( const wxString& aPath )
{
    std::error_code ec;
    return !aPath.IsEmpty() && std::filesystem::exists( fsPath( aPath ), ec );
}


static uint64_t fileSize( const wxString& aPath )
{
    std::error_code ec;
    uint64_t        size = std::filesystem::file_size( fsPath( aPath ), ec );
    return ec ? 0 : size;
}


static bool removeFile( const wxString& aPath )
{
    std::error_code ec;
    return std::filesystem::remove( fsPath( aPath ), ec );
}


static void removeTree( const wxString& aPath )
{
    std::error_code ec;
    std::filesystem::remove_all( fsPath( aPath ), ec );
}


static bool makeDir( const wxString& aPath )
{
    std::error_code ec;
    std::filesystem::create_directories( fsPath( aPath ), ec );
    return std::filesystem::is_directory( fsPath( aPath ), ec );
}


/// Puts aFrom in the place of aTo, which may exist.
static bool replaceFile( const wxString& aFrom, const wxString& aTo )
{
    std::error_code ec;

    // On Windows a virus scanner or the search index may have either of them open for a moment.
    for( int i = 0; i < 10; i++ )
    {
        std::filesystem::rename( fsPath( aFrom ), fsPath( aTo ), ec );

        if( !ec )
            return true;

        sleepMs( 50 );
    }

    return false;
}


static bool readFile( const wxString& aPath, std::string& aText )
{
    std::ifstream in( fsPath( aPath ), std::ios::binary );

    if( !in )
        return false;

    std::stringstream text;
    text << in.rdbuf();
    aText = text.str();
    return true;
}


/// Writes a small file so that whoever reads it finds the old text or the new one, never half of it.
static bool writeFile( const wxString& aPath, const std::string& aText )
{
    wxString tmp = aPath + wxString::Format( wxS( ".%lu.tmp" ), wxGetProcessId() );

    {
        std::ofstream out( fsPath( tmp ), std::ios::binary | std::ios::trunc );
        out << aText;
        out.close();

        if( !out )
        {
            removeFile( tmp );
            return false;
        }
    }

    if( replaceFile( tmp, aPath ) )
        return true;

    removeFile( tmp );
    return false;
}


/// The object in a JSON file, or an empty one when there is none that can be read.
static nlohmann::json readJson( const wxString& aPath )
{
    std::string text;

    if( readFile( aPath, text ) )
    {
        nlohmann::json json = nlohmann::json::parse( text, nullptr, false );

        if( json.is_object() )
            return json;
    }

    return nlohmann::json::object();
}


// nlohmann's value() throws when what is there has another type
static std::string bytesOf( const nlohmann::json& aJson, const char* aKey )
{
    auto it = aJson.find( aKey );
    return it != aJson.end() && it->is_string() ? it->get<std::string>() : std::string();
}


static wxString textOf( const nlohmann::json& aJson, const char* aKey )
{
    return wxString::FromUTF8( bytesOf( aJson, aKey ) );
}


static int64_t numberOf( const nlohmann::json& aJson, const char* aKey )
{
    auto it = aJson.find( aKey );
    return it != aJson.end() && it->is_number_integer() ? it->get<int64_t>() : 0;
}


static bool flagOf( const nlohmann::json& aJson, const char* aKey )
{
    auto it = aJson.find( aKey );
    return it != aJson.end() && it->is_boolean() && it->get<bool>();
}


/// Whether another process holds a lock now.
static bool isHeld( const wxString& aLockName )
{
    FILE_LOCK lock;
    bool      held = false;

    lock.OpenForInspect( inDir( aLockName ), held );
    return held;
}


/// Whether two paths are the same place: links and, on Windows, capitals may differ.
static bool samePath( const wxString& aFirst, const wxString& aSecond )
{
    if( aFirst.IsEmpty() || aSecond.IsEmpty() )
        return false;

    std::error_code ec;
    return aFirst == aSecond || std::filesystem::equivalent( fsPath( aFirst ), fsPath( aSecond ), ec );
}


// ------------------------------------------------------------------------------------------------- state

namespace
{

/**
 * state.json: { version, target, ready, by_hand, attempts, interrupted, started, last_error }, and when they apply
 * trouble { version, count, why } and answer { outcome, message }.
 *
 * Its lock is held as long as this object lives, so that two Junctions, or the check's thread and the quit, do not lose
 * each other's changes.  That has to be moments: the quit waits for it.
 */
class STATE
{
public:
    STATE()
    {
        makeDir( DESKTOP_UPDATE::Dir() );

        // Whoever has it is about to let go.  When not (a stopped process), going on is better than doing nothing.
        for( int i = 0; i < 20; i++ )
        {
            bool created = false;

            if( m_lock.Acquire( inDir( STATE_LOCK ), created ) != FILE_LOCK::STATE::BUSY )
                break;

            sleepMs( POLL_MS );
        }

        json = readJson( inDir( STATE_JSON ) );
    }

    bool Write() const
    {
        return writeFile( inDir( STATE_JSON ),
                          json.dump( 2, ' ', false, nlohmann::json::error_handler_t::replace ) + "\n" );
    }

    nlohmann::json json;

private:
    FILE_LOCK m_lock;
};

} // namespace


/// Whether a version can name a folder in Dir(): it comes from the server.
static bool isVersionName( const wxString& aName )
{
    if( aName.IsEmpty() || aName.length() > 40 || !wxIsdigit( aName[0] ) || aName.Last() == '.' )
        return false;

    return aName.find_first_not_of( wxS( "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.+-_" ) )
           == wxString::npos;
}


static bool isNewer( const wxString& aVersion )
{
    return UPDATE_MANAGER::IsNewerVersion( aVersion, DESKTOP_UPDATE::CurrentVersion() );
}


static bool gaveUp( const nlohmann::json& aState )
{
    return numberOf( aState, "attempts" ) >= MAX_FAILED || numberOf( aState, "interrupted" ) >= MAX_INTERRUPTED;
}


/// Removes a version's folder and its unpacked copy, which is elsewhere when the cache is not on Junction's disk.
static void removeVersion( const wxString& aVersion, const wxString& aKeepCopy = wxEmptyString )
{
    wxString copy = textOf( readJson( inVersion( aVersion, wxS( "prepared.json" ) ) ), "new" );
    bool     hidden = false;

    for( const std::filesystem::path& part : fsPath( copy ) )
        hidden = part != ".." && ( hidden || part == ".junction-update" );

    if( hidden && copy != aKeepCopy )
    {
        removeTree( copy );

        // ... and the hidden folder, when nothing is left in it: remove() does not take a folder that is not empty
        std::error_code ec;

        for( std::filesystem::path path = fsPath( copy ); path.filename() != ".junction-update"; )
        {
            path = path.parent_path();

            if( !std::filesystem::remove( path, ec ) )
                break;
        }
    }

    removeTree( inDir( aVersion ) );
}


/// The names in Dir() that are versions' folders.
static std::vector<wxString> versionFolders()
{
    std::vector<wxString> names;
    std::error_code       ec;

    for( std::filesystem::directory_iterator it( fsPath( DESKTOP_UPDATE::Dir() ), ec ), end; !ec && it != end;
         it.increment( ec ) )
    {
        wxString        name( it->path().filename().c_str() );
        std::error_code unknown;

        if( isVersionName( name ) && it->is_directory( unknown ) )
            names.push_back( name );
    }

    return names;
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


/// As the server names it.  A release is for one of them, so this program has to be of the same kind.
static const char* architecture()
{
#if defined( __aarch64__ ) || defined( _M_ARM64 )
    return "arm64";
#else
    return "x86_64";
#endif
}


wxString DESKTOP_UPDATE::CurrentVersion()
{
    wxString v;

    if( wxGetEnv( wxS( "JX_UPDATE_AS_VERSION" ), &v ) && !v.IsEmpty() )
        return v;

    return KICAD_COLLAB_PRODUCT_VERSION;
}


wxString DESKTOP_UPDATE::ServerUrl( const wxString& aPath )
{
    wxString server;

    if( !wxGetEnv( wxS( "JX_UPDATE_SERVER" ), &server ) || server.IsEmpty() )
        server = KICAD_COLLAB_PRODUCT_SITE;

    if( server.EndsWith( wxS( "/" ) ) )
        server.RemoveLast();

    KICAD_CURL_EASY curl;

    return server + aPath + wxS( "?platform=" ) + Platform() + wxS( "&arch=" ) + architecture() + wxS( "&from=" )
           + wxString::FromUTF8( curl.Escape( utf8( CurrentVersion() ) ) );
}


wxString DESKTOP_UPDATE::ServerError( const std::string& aAnswer )
{
    wxString text = textOf( nlohmann::json::parse( aAnswer, nullptr, false ), "error" );

    text.Replace( wxS( "\n" ), wxS( " " ) );
    return text.Left( 200 );
}


wxString DESKTOP_UPDATE::Dir()
{
    wxFileName dir( PATHS::GetUserCachePath(), wxEmptyString );
    dir.AppendDir( wxS( "desktop-update" ) );
    return dir.GetPath();
}


/// What the install replaces: the app bundle (macOS), the folder holding usr/ (Linux), the installed junction.exe
/// (Windows).  Empty when this copy is not one an update can replace.
static wxString installTarget( wxString* aWhy = nullptr )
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

    // People may give the app another name.  A build from the source tree has KiCad's identifier: it is no release.
    CFBundleRef bundle = CFBundleGetMainBundle();
    CFStringRef id = bundle ? CFBundleGetIdentifier( bundle ) : nullptr;

    if( !id || CFStringCompare( id, CFSTR( "dev.notaroomba.junction" ), 0 ) != kCFCompareEqualTo )
        return why( _( "This is a development build, not an installed Junction." ) );

    // macOS runs an app that was downloaded and never moved from a read-only copy at a random place
    if( app.Contains( wxS( "/AppTranslocation/" ) ) )
        return why( _( "Junction has to be moved to the Applications folder first." ) );

    struct statfs volume = {};

    if( statfs( app.fn_str(), &volume ) == 0 && ( volume.f_flags & MNT_RDONLY ) )
        return why( _( "Junction is running from its disk image.  Move it to the Applications folder first." ) );

    wxString parent = wxFileName( app ).GetPath();

    if( access( parent.fn_str(), W_OK ) != 0 || access( app.fn_str(), W_OK ) != 0 )
        return why( wxString::Format( _( "This account is not allowed to change %s." ), app ) );

    return app;
#elif defined( __WXMSW__ )
    // <install folder>\bin\junction.exe, with the installer's uninstall.exe in <install folder>
    wxFileName fn( exe );
    wxFileName installDir( fn.GetPath(), wxEmptyString );

    bool installed = fn.GetName().IsSameAs( wxS( "junction" ), false ) && fn.GetDirCount() > 0
                     && fn.GetDirs().Last().IsSameAs( wxS( "bin" ), false );

    if( installed )
    {
        installDir.RemoveLastDir();
        installed = wxFileName::FileExists( wxFileName( installDir.GetPath(), wxS( "uninstall.exe" ) ).GetFullPath() );
    }

    if( !installed )
        return why( _( "This copy of Junction was not installed with the Junction installer." ) );

    return exe;
#else
    // <root>/usr/bin/Junction from the release tarball, which also has <root>/usr/lib/kicad-collab
    wxFileName           fn( exe );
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
        return why( wxString::Format( _( "This account is not allowed to change %s." ), root.GetPath() ) );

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


/// Whether the release in the state is this copy of Junction's to install.  Two copies (the installed one and one in
/// Downloads, or a build) have the same Dir(): each leaves the other's release alone, unless that copy is gone.
static bool isOurs( const nlohmann::json& aState )
{
    wxString target = textOf( aState, "target" );
    return target.IsEmpty() || samePath( target, installTarget() ) || !pathExists( target );
}


/// Whether a version is all there and ready for aTarget: prepare-update writes prepared.json at its very end.
static bool isPrepared( const wxString& aVersion, const wxString& aTarget )
{
    nlohmann::json prepared = readJson( inVersion( aVersion, wxS( "prepared.json" ) ) );

    if( textOf( prepared, "version" ) != aVersion || !samePath( textOf( prepared, "target" ), aTarget ) )
        return false;

    // The unpacked copy, or on Windows the installer itself
    wxString what = textOf( prepared, "new" );

    if( what.IsEmpty() )
    {
        wxString file = textOf( readJson( inVersion( aVersion, wxS( "update.json" ) ) ), "file" );
        what = file.IsEmpty() ? file : inVersion( aVersion, file );
    }

    return pathExists( what );
}


/// Whether the release in the state can be installed now, in the place of this copy of Junction.
static bool isReady( const nlohmann::json& aState )
{
    const wxString version = textOf( aState, "version" );
    const wxString target = installTarget();

    return flagOf( aState, "ready" ) && !flagOf( aState, "held" ) && !gaveUp( aState ) && samePath( textOf( aState, "target" ), target )
           && isVersionName( version ) && isNewer( version ) && isPrepared( version, target );
}


std::optional<wxString> DESKTOP_UPDATE::StagedVersion()
{
    nlohmann::json state = readJson( inDir( STATE_JSON ) );

    if( !isReady( state ) )
        return std::nullopt;

    return textOf( state, "version" );
}


bool DESKTOP_UPDATE::StagedByHand()
{
    nlohmann::json state = readJson( inDir( STATE_JSON ) );

    return isReady( state ) && flagOf( state, "by_hand" );
}


void DESKTOP_UPDATE::Offered( const wxString& aVersion, bool aAutomatic )
{
    try
    {
        if( !pathExists( inDir( STATE_JSON ) ) )
            return;

        STATE          state;
        const wxString staged = textOf( state.json, "version" );
        const bool     before = flagOf( state.json, "held" );
        bool           held = before;

        if( staged == aVersion )
            held = !aAutomatic;
        else if( UPDATE_MANAGER::IsNewerVersion( staged, aVersion ) )
            held = true;

        if( held == before )
            return;

        wxLogTrace( traceUpdate, wxS( "Junction %s is %s" ), staged, held ? wxS( "held back" ) : wxS( "free again" ) );
        state.json["held"] = held;
        state.Write();
    }
    catch( const std::exception& e )
    {
        wxLogTrace( traceUpdate, wxS( "what the server offers: %s" ), wxString::FromUTF8( e.what() ) );
    }
}


void DESKTOP_UPDATE::SetRelaunch( bool aRelaunch )
{
    s_relaunch = aRelaunch;
}


// ------------------------------------------------------------------------------------------------- the helper

namespace
{

/**
 * A run of junction-engine-host.  It is a program of its own: it goes on when this object goes and when Junction quits,
 * and holds nothing of Junction's open (its files, its sockets), so that the next Junction finds them free.
 */
class HELPER
{
public:
    HELPER() = default;
    ~HELPER();

    HELPER( const HELPER& ) = delete;
    HELPER& operator=( const HELPER& ) = delete;

    /// What it prints goes to aLog, a new file.  False when it could not be started.
    bool Start( const std::vector<wxString>& aArgs, const wxString& aLog )
    {
        return start( ENGINE_BUNDLES::HostExecutable(), aArgs, aLog, false );
    }

    /// What it prints is for Read(); only its complaints go to the end of aLog.  aProgram: the host, or a copy of it.
    bool StartTalking( const wxString& aProgram, const std::vector<wxString>& aArgs, const wxString& aLog )
    {
        return start( aProgram, aArgs, aLog, true );
    }

    /// Adds what it has printed to aText, waiting up to aMs for more.  False once there will be no more.
    bool Read( std::string& aText, int aMs );

    /// Whether it has ended, waiting up to aMs for that.
    bool Ended( int aMs );

    long          ExitCode() const { return m_exitCode; }
    unsigned long Pid() const { return m_pid; }

    void Kill();

private:
    bool start( const wxString& aProgram, const std::vector<wxString>& aArgs, const wxString& aLog, bool aTalk );

    unsigned long m_pid = 0;
    long          m_exitCode = -1;

#ifdef __WXMSW__
    HANDLE m_process = nullptr;
    HANDLE m_output = nullptr;
#else
    int  m_output = -1;
    bool m_ended = false;
#endif
};


#ifdef __WXMSW__

/// One argument of a command line, so that the program finds the same text in its argv: a quote needs a backslash, and
/// backslashes count double when a quote follows them.
static std::wstring quoted( const wxString& aArg )
{
    std::wstring text = L"\"";
    size_t       backslashes = 0;

    for( wchar_t c : aArg.ToStdWstring() )
    {
        if( c == L'\\' )
        {
            backslashes++;
            continue;
        }

        text.append( c == L'"' ? backslashes * 2 + 1 : backslashes, L'\\' );
        text += c;
        backslashes = 0;
    }

    text.append( backslashes * 2, L'\\' );
    return text + L"\"";
}


HELPER::~HELPER()
{
    if( m_process )
        CloseHandle( m_process );

    if( m_output )
        CloseHandle( m_output );
}


bool HELPER::start( const wxString& aProgram, const std::vector<wxString>& aArgs, const wxString& aLog, bool aTalk )
{
    if( aProgram.IsEmpty() )
        return false;

    std::wstring line = quoted( aProgram );

    for( const wxString& arg : aArgs )
        line += L" " + quoted( arg );

    // The helper opens these files itself as well, so they are shared.
    const DWORD         share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    SECURITY_ATTRIBUTES inherit = { sizeof( inherit ), nullptr, TRUE };
    HANDLE              input = CreateFileW( L"NUL", GENERIC_READ, share, &inherit, OPEN_EXISTING, 0, nullptr );
    HANDLE              errors = CreateFileW( aLog.wc_str(),
                                              aTalk ? FILE_APPEND_DATA | SYNCHRONIZE : GENERIC_WRITE, share, &inherit,
                                              aTalk ? OPEN_ALWAYS : CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr );
    HANDLE              output = nullptr;

    if( errors == INVALID_HANDLE_VALUE )
        errors = CreateFileW( L"NUL", GENERIC_WRITE, share, &inherit, OPEN_EXISTING, 0, nullptr );

    bool ok = input != INVALID_HANDLE_VALUE && errors != INVALID_HANDLE_VALUE;

    if( ok && aTalk )
        ok = CreatePipe( &m_output, &output, &inherit, 0 ) && SetHandleInformation( m_output, HANDLE_FLAG_INHERIT, 0 );

    // Only these are inherited, not everything of Junction's that happens to be inheritable.
    std::vector<HANDLE> handles = { input, errors };

    if( output )
        handles.push_back( output );

    SIZE_T size = 0;
    InitializeProcThreadAttributeList( nullptr, 1, 0, &size );

    std::vector<char>            buffer( size );
    LPPROC_THREAD_ATTRIBUTE_LIST attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>( buffer.data() );
    bool                         listed = ok && InitializeProcThreadAttributeList( attributes, 1, 0, &size );

    ok = listed
         && UpdateProcThreadAttribute( attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles.data(),
                                       handles.size() * sizeof( HANDLE ), nullptr, nullptr );

    if( ok )
    {
        STARTUPINFOEXW si = {};
        si.StartupInfo.cb = sizeof( si );
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = input;
        si.StartupInfo.hStdOutput = output ? output : errors;
        si.StartupInfo.hStdError = errors;
        si.lpAttributeList = attributes;

        PROCESS_INFORMATION pi = {};
        const std::wstring  program = aProgram.ToStdWstring();
        const wxString      dir = DESKTOP_UPDATE::Dir();
        const DWORD         flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT
                                    | EXTENDED_STARTUPINFO_PRESENT;

        // Whoever started Junction may have put it in a job whose programs all end with it: out of that one.  A job
        // that does not allow it makes the call fail.
        for( DWORD breakaway : { (DWORD) CREATE_BREAKAWAY_FROM_JOB, (DWORD) 0 } )
        {
            // Its folder is not Junction's current one: that may be in the installation, and a folder that is some
            // program's current one cannot be moved.
            std::wstring command = line;
            ok = CreateProcessW( program.c_str(), command.data(), nullptr, nullptr, TRUE, flags | breakaway,
                                 const_cast<wchar_t*>( s_environment.m_block.data() ),
                                 pathExists( dir ) ? dir.wc_str() : nullptr, &si.StartupInfo, &pi );

            if( ok )
                break;
        }

        if( ok )
        {
            CloseHandle( pi.hThread );
            m_process = pi.hProcess;
            m_pid = pi.dwProcessId;
        }
    }

    if( listed )
        DeleteProcThreadAttributeList( attributes );

    for( HANDLE handle : { input, errors, output } )
    {
        if( handle && handle != INVALID_HANDLE_VALUE )
            CloseHandle( handle );
    }

    return ok;
}


bool HELPER::Read( std::string& aText, int aMs )
{
    // Anonymous pipes cannot be waited for, only asked.
    for( int waited = 0;; waited += 20 )
    {
        DWORD available = 0;

        if( !m_output || !PeekNamedPipe( m_output, nullptr, 0, nullptr, &available, nullptr ) )
            return false;

        if( available > 0 )
        {
            char  buffer[4096];
            DWORD count = 0;

            if( !ReadFile( m_output, buffer, std::min<DWORD>( available, sizeof( buffer ) ), &count, nullptr ) )
                return false;

            aText.append( buffer, count );
            return true;
        }

        if( waited >= aMs )
            return true;

        Sleep( 20 );
    }
}


bool HELPER::Ended( int aMs )
{
    if( !m_process || WaitForSingleObject( m_process, aMs ) != WAIT_OBJECT_0 )
        return !m_process;

    DWORD code = 0;

    if( GetExitCodeProcess( m_process, &code ) )
        m_exitCode = static_cast<long>( code );

    return true;
}


void HELPER::Kill()
{
    if( m_process )
        TerminateProcess( m_process, 1 );
}

#else

HELPER::~HELPER()
{
    if( m_output >= 0 )
        close( m_output );

    Ended( 0 );
}


bool HELPER::start( const wxString& aProgram, const std::vector<wxString>& aArgs, const wxString& aLog, bool aTalk )
{
    if( aProgram.IsEmpty() )
        return false;

    std::vector<std::string> args = { std::string( aProgram.fn_str() ) };

    for( const wxString& arg : aArgs )
        args.emplace_back( arg.fn_str() );

    std::vector<char*> argv;
    std::vector<char*> env;

    for( std::string& arg : args )
        argv.push_back( arg.data() );

    for( const std::string& variable : s_environment.m_strings )
        env.push_back( const_cast<char*>( variable.c_str() ) );

    argv.push_back( nullptr );
    env.push_back( nullptr );

    int output = -1;

    if( aTalk )
    {
        int ends[2];

#ifdef __linux__
        if( pipe2( ends, O_CLOEXEC ) != 0 )
#else
        if( pipe( ends ) != 0 )
#endif
            return false;

        // Above the three that every program has, which may be free when Junction was started without them; and not
        // handed on to what other threads start meanwhile, or the end of this pipe would never come.
        m_output = fcntl( ends[0], F_DUPFD_CLOEXEC, 3 );
        output = fcntl( ends[1], F_DUPFD_CLOEXEC, 3 );
        close( ends[0] );
        close( ends[1] );
    }

    const std::string          log( aLog.fn_str() );
    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init( &actions );
    posix_spawn_file_actions_addopen( &actions, 0, "/dev/null", O_RDONLY, 0 );
    posix_spawn_file_actions_addopen( &actions, 2, log.c_str(), O_WRONLY | O_CREAT | O_APPEND | ( aTalk ? 0 : O_TRUNC ),
                                      0644 );
    posix_spawn_file_actions_adddup2( &actions, aTalk ? output : 2, 1 );

    posix_spawnattr_t attr;
    posix_spawnattr_init( &attr );
    short flags = POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF;

    // Signals as in a program that was just started, whatever this thread has blocked or Junction ignores
    sigset_t none, usual;
    sigemptyset( &none );
    sigemptyset( &usual );

    for( int s : { SIGCHLD, SIGHUP, SIGINT, SIGPIPE, SIGQUIT, SIGTERM } )
        sigaddset( &usual, s );

    posix_spawnattr_setsigmask( &attr, &none );
    posix_spawnattr_setsigdefault( &attr, &usual );

    // Away from Junction's terminal, so that closing that one or Ctrl+C in it does not stop an install half way
#ifdef POSIX_SPAWN_SETSID
    flags |= POSIX_SPAWN_SETSID;
#else
    flags |= POSIX_SPAWN_SETPGROUP;
    posix_spawnattr_setpgroup( &attr, 0 );
#endif

    // Nothing else of Junction's stays open in it
#if defined( POSIX_SPAWN_CLOEXEC_DEFAULT )
    flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#elif defined( __GLIBC_PREREQ )
#if __GLIBC_PREREQ( 2, 34 )
    posix_spawn_file_actions_addclosefrom_np( &actions, 3 );
#endif
#endif

#if defined( __GLIBC_PREREQ )
#if __GLIBC_PREREQ( 2, 29 )
    // Nor is its current folder one that the install replaces: Junction, which it opens at the end, starts in the same
    std::string home( wxGetHomeDir().fn_str() );
    posix_spawn_file_actions_addchdir_np( &actions, access( home.c_str(), X_OK ) == 0 ? home.c_str() : "/" );
#endif
#endif

    posix_spawnattr_setflags( &attr, flags );

    pid_t pid = 0;
    int   err = EBADF;

    if( !aTalk || ( m_output >= 0 && output >= 0 ) )
        err = posix_spawn( &pid, argv[0], &actions, &attr, argv.data(), env.data() );

    posix_spawn_file_actions_destroy( &actions );
    posix_spawnattr_destroy( &attr );

    if( output >= 0 )
        close( output );

    if( err != 0 )
    {
        wxLogTrace( traceUpdate, wxS( "%s did not start: %s" ), aProgram, wxString( strerror( err ) ) );
        return false;
    }

    m_pid = pid;
    return true;
}


bool HELPER::Read( std::string& aText, int aMs )
{
    struct pollfd wait = { m_output, POLLIN, 0 };

    if( m_output < 0 )
        return false;

    int ready = poll( &wait, 1, aMs );

    if( ready == 0 || ( ready < 0 && errno == EINTR ) )
        return true;

    char    buffer[4096];
    ssize_t count = ready < 0 ? -1 : read( m_output, buffer, sizeof( buffer ) );

    if( count > 0 )
        aText.append( buffer, count );

    return count > 0 || ( count < 0 && errno == EINTR );
}


bool HELPER::Ended( int aMs )
{
    for( int waited = 0; m_pid && !m_ended; waited += 20 )
    {
        int   status = 0;
        pid_t pid = waitpid( static_cast<pid_t>( m_pid ), &status, WNOHANG );

        if( pid > 0 )
            m_exitCode = WIFEXITED( status ) ? WEXITSTATUS( status ) : -1;

        if( pid > 0 || ( pid < 0 && errno != EINTR ) )
            m_ended = true;
        else if( waited >= aMs )
            return false;
        else
            sleepMs( 20 );
    }

    return true;
}


void HELPER::Kill()
{
    if( m_pid && !m_ended )
        kill( static_cast<pid_t>( m_pid ), SIGKILL );

    Ended( 1000 );
}

#endif

} // namespace


std::vector<wxString> DESKTOP_UPDATE::OtherProgramsOpen()
{
    std::vector<wxString> names;
    wxString              target = installTarget();

    if( target.IsEmpty() )
        return names;

#ifdef __WXMSW__
    const wxString nowhere = wxS( "NUL" );
#else
    const wxString nowhere = wxS( "/dev/null" );
#endif

    HELPER helper;

    if( !helper.StartTalking( ENGINE_BUNDLES::HostExecutable(),
                              { wxS( "update-busy" ), wxS( "--platform" ), Platform(), wxS( "--target" ), target,
                                wxS( "--except-pid" ), wxString::Format( wxS( "%lu" ), wxGetProcessId() ) },
                              nowhere ) )
    {
        return names;
    }

    // It takes a fraction of a second.  Without an answer nothing is lost: the install looks again by itself.
    const auto  end = std::chrono::steady_clock::now() + std::chrono::seconds( 5 );
    std::string said;

    while( helper.Read( said, POLL_MS ) )
    {
        if( std::chrono::steady_clock::now() > end )
        {
            helper.Kill();
            return names;
        }
    }

    helper.Ended( 1000 );

    std::istringstream lines( said );
    std::string        line;

    while( std::getline( lines, line ) )
    {
        wxString name = wxString::FromUTF8( line ).AfterFirst( '\t' ).Trim();

        if( !name.IsEmpty() && std::find( names.begin(), names.end(), name ) == names.end() )
            names.push_back( name );
    }

    return names;
}


// ------------------------------------------------------------------------------------------------- download

/// Throws when the person cancelled or Junction is quitting.  Everything that waits calls it several times a second.
static void checkCancelled( PROGRESS_REPORTER* aReporter )
{
    if( ( aReporter && !aReporter->KeepRefreshing() ) || KICAD_CURL::IsShuttingDown() )
        throw NOT_STAGED{ _( "The update was cancelled." ) };
}


static void pauseFor( int aMs, PROGRESS_REPORTER* aReporter )
{
    for( int left = aMs; left > 0; left -= POLL_MS )
    {
        checkCancelled( aReporter );
        sleepMs( std::min( left, POLL_MS ) );
    }

    checkCancelled( aReporter );
}


static void report( const wxString& aText, PROGRESS_REPORTER* aReporter )
{
    if( aReporter )
        aReporter->Report( aText );
}


/**
 * Runs the GET that is set up on aCurl.  Returns curl's result; aStatus is the HTTP status, 0 without an answer.
 *
 * Not with KICAD_CURL_EASY::Perform(): curl_easy_perform() asks whether to go on only about once a second while nothing
 * arrives, and not at all while it looks up a name, and Junction has to be able to quit at any time.
 */
static CURLcode transfer( KICAD_CURL_EASY& aCurl, const std::vector<std::string>& aHeaders, long* aStatus,
                          PROGRESS_REPORTER* aReporter, const std::function<void()>& aTick = nullptr )
{
    CURL*       easy = aCurl.GetCurl();
    CURLM*      multi = curl_multi_init();
    curl_slist* headers = nullptr;
    CURLcode    result = CURLE_FAILED_INIT;

    for( const std::string& header : aHeaders )
        headers = curl_slist_append( headers, header.c_str() );

    curl_easy_setopt( easy, CURLOPT_HTTPHEADER, headers );
    curl_easy_setopt( easy, CURLOPT_FOLLOWLOCATION, 1L );
    curl_easy_setopt( easy, CURLOPT_NOSIGNAL, 1L );   // this is not the main thread
    curl_easy_setopt( easy, CURLOPT_CONNECTTIMEOUT, 30L );

#if LIBCURL_VERSION_NUM >= 0x075700
    // Leave a name that is still being looked up behind instead of waiting for it, which can take a minute
    curl_easy_setopt( easy, CURLOPT_QUICK_EXIT, 1L );
#endif

    curl_multi_add_handle( multi, easy );

    auto finish = [&]()
    {
        curl_multi_remove_handle( multi, easy );
        curl_multi_cleanup( multi );
        curl_easy_setopt( easy, CURLOPT_HTTPHEADER, nullptr );
        curl_slist_free_all( headers );
    };

    try
    {
        for( int running = 1; running; )
        {
            checkCancelled( aReporter );

            if( curl_multi_perform( multi, &running ) != CURLM_OK )
                break;

            if( aTick )
                aTick();

            if( running && curl_multi_poll( multi, nullptr, 0, POLL_MS, nullptr ) != CURLM_OK )
                break;
        }
    }
    catch( ... )
    {
        finish();
        throw;
    }

    int left = 0;

    while( CURLMsg* message = curl_multi_info_read( multi, &left ) )
    {
        if( message->msg == CURLMSG_DONE )
            result = message->data.result;
    }

    *aStatus = 0;
    curl_easy_getinfo( easy, CURLINFO_RESPONSE_CODE, aStatus );
    finish();
    return result;
}


namespace
{

/// What the server has for this computer.  manifest is kept as it came: the signature is over those bytes.
struct OFFER
{
    std::string manifest;
    std::string signature;
    std::string url;
    std::string sha256;
    wxString    file;
    uint64_t    size = 0;
};

} // namespace


/// Keeps up to 64 KB, which is far more than an offer has.
static size_t keepText( char* aData, size_t aSize, size_t aCount, void* aText )
{
    std::string* text = static_cast<std::string*>( aText );

    if( text->size() + aSize * aCount > ( 64 << 10 ) )
        return 0;

    text->append( aData, aSize * aCount );
    return aSize * aCount;
}


static OFFER fetchOffer( const wxString& aVersion, PROGRESS_REPORTER* aReporter )
{
    wxString testServer;
    wxGetEnv( wxS( "JX_UPDATE_SERVER" ), &testServer );

    std::string body;
    long        status = 0;
    CURLcode    result = CURLE_OK;

    // The version check has just reached the same server, so one more try gets past a hiccup.
    for( int attempt = 0; attempt < 2; attempt++ )
    {
        if( attempt > 0 )
            pauseFor( 3000, aReporter );

        KICAD_CURL_EASY curl;
        body.clear();
        curl.SetURL( utf8( DESKTOP_UPDATE::ServerUrl( wxS( "/api/desktop/update" ) ) ) );
        curl.SetTimeout( 60 );
        curl_easy_setopt( curl.GetCurl(), CURLOPT_WRITEFUNCTION, keepText );
        curl_easy_setopt( curl.GetCurl(), CURLOPT_WRITEDATA, &body );

        result = transfer( curl, { "Accept: application/json" }, &status, aReporter );

        if( result == CURLE_OK ? status < 500 : result == CURLE_WRITE_ERROR )
            break;
    }

    auto unusable = [&]( const wxString& aWhy )
    {
        wxLogTrace( traceUpdate, wxS( "the offer cannot be used: %s" ), aWhy );
        return NOT_STAGED{ _( "The update server gave an answer that Junction does not understand." ) };
    };

    if( result == CURLE_WRITE_ERROR )
        throw unusable( wxS( "it is too long" ) );

    if( result != CURLE_OK )
        throw NOT_STAGED{ wxString::Format( _( "The update server could not be reached: %s." ),
                                            wxString::FromUTF8( curl_easy_strerror( result ) ) ) };

    const wxString notThere = wxString::Format( _( "There is no download of Junction %s for this computer yet." ),
                                                aVersion );

    if( status != 200 )
    {
        // Such as that updates are paused, or that there is none for this processor
        if( const wxString why = DESKTOP_UPDATE::ServerError( body ); !why.IsEmpty() )
            throw NOT_STAGED{ why };
    }

    if( status == 404 )
        throw NOT_STAGED{ notThere };

    if( status != 200 )
        throw NOT_STAGED{ wxString::Format( _( "The update server answered with error %ld." ), status ) };

    OFFER          offer;
    nlohmann::json answer = nlohmann::json::parse( body, nullptr, false );
    offer.manifest = bytesOf( answer, "manifest" );
    offer.signature = bytesOf( answer, "signature" );

    nlohmann::json manifest = nlohmann::json::parse( offer.manifest, nullptr, false );

    if( !manifest.is_object() || offer.signature.empty() )
        throw unusable( wxS( "it is not what an offer looks like" ) );

    offer.url = bytesOf( manifest, "url" );
    offer.sha256 = bytesOf( manifest, "sha256" );
    offer.file = textOf( manifest, "file" );
    offer.size = static_cast<uint64_t>( std::max<int64_t>( numberOf( manifest, "size" ), 0 ) );

    // The offer is always the newest release, and so is the version the check found: when they differ, the newest one's
    // file for this computer is still being made.
    if( textOf( manifest, "version" ) != aVersion )
        throw NOT_STAGED{ notThere };

    if( !isNewer( aVersion ) )
        throw NOT_STAGED{ wxString::Format( _( "Junction %s is not newer than this one." ), aVersion ) };

    if( textOf( manifest, "platform" ) != DESKTOP_UPDATE::Platform() )
        throw unusable( wxS( "it is for another platform" ) );

    // It becomes a file in the version's folder, beside update.json and what the helper and this write there
    const wxString lower = offer.file.Lower();

    if( lower.IsEmpty() || lower.StartsWith( wxS( "." ) ) || lower.EndsWith( wxS( "." ) )
        || lower.find_first_of( wxS( "/\\:*?\"<>|" ) ) != wxString::npos || lower.StartsWith( wxS( "update." ) )
        || lower.StartsWith( wxS( "prepare" ) ) || lower.StartsWith( wxS( "verify." ) ) || lower == wxS( "new" ) )
    {
        throw unusable( wxS( "it names an unexpected file" ) );
    }

    if( offer.url.rfind( "https://", 0 ) != 0 && testServer.IsEmpty() )
        throw unusable( wxS( "the file is not on https" ) );

    if( offer.size == 0 || offer.size > MAX_RELEASE_SIZE )
        throw unusable( wxS( "the file has an unexpected size" ) );

    return offer;
}


namespace
{

/**
 * Where a download goes: <file>.part, opened when the first bytes arrive, because only then it is known whether the
 * server goes on from where the file ends (206) or starts over (200).
 */
struct PART_FILE
{
    CURL*         curl = nullptr;
    wxString      path;
    uint64_t      whole = 0;        ///< bytes of the complete file
    uint64_t      have = 0;         ///< bytes in the file now
    uint64_t      asked = 0;        ///< where the server was asked to start
    std::string   range;            ///< the answer's Content-Range
    std::ofstream out;
    bool          startedOver = false; ///< it sent all of the file again
    bool          misfit = false;   ///< the server goes on from somewhere else
    bool          tooLong = false;  ///< there is more of it than the manifest says
    bool          diskError = false;

    static size_t Header( char* aData, size_t aSize, size_t aCount, void* aPart );
    static size_t Body( char* aData, size_t aSize, size_t aCount, void* aPart );
};


size_t PART_FILE::Header( char* aData, size_t aSize, size_t aCount, void* aPart )
{
    PART_FILE* part = static_cast<PART_FILE*>( aPart );
    wxString   line = wxString::From8BitData( aData, aSize * aCount ).Lower();
    wxString   rest;

    if( line.StartsWith( wxS( "http/" ) ) )   // the next answer, after a redirect
        part->range.clear();
    else if( line.StartsWith( wxS( "content-range:" ), &rest ) )
        part->range = utf8( rest.Trim( false ).Trim() );

    return aSize * aCount;
}


size_t PART_FILE::Body( char* aData, size_t aSize, size_t aCount, void* aPart )
{
    PART_FILE* part = static_cast<PART_FILE*>( aPart );
    uint64_t   bytes = aSize * aCount;
    long       status = 0;

    curl_easy_getinfo( part->curl, CURLINFO_RESPONSE_CODE, &status );

    if( status != 200 && status != 206 )
        return bytes;   // the text of an error, not the file

    if( !part->out.is_open() )
    {
        const bool goesOn = status == 206 && part->asked > 0;
        curl_off_t length = -1;

        if( goesOn && part->range.rfind( "bytes " + std::to_string( part->asked ) + "-", 0 ) != 0 )
        {
            part->misfit = true;
            return 0;
        }

        if( !goesOn )
        {
            part->have = 0;
            part->startedOver = true;
        }

        curl_easy_getinfo( part->curl, CURLINFO_CONTENT_LENGTH_DOWNLOAD_T, &length );

        if( length > 0 && part->have + length > part->whole )
        {
            part->tooLong = true;
            return 0;
        }

        part->out.open( fsPath( part->path ), std::ios::binary | ( goesOn ? std::ios::app : std::ios::trunc ) );
    }

    if( part->have + bytes > part->whole )
    {
        part->tooLong = true;
        return 0;
    }

    part->out.write( aData, static_cast<std::streamsize>( bytes ) );

    if( !part->out )
    {
        part->diskError = true;
        return 0;
    }

    part->have += bytes;
    return bytes;
}

} // namespace


/// Downloads the release to aFile, going on from where an earlier try stopped.  True when all of it came just now.
/// Whether it is the right file is for the helper to say: its size alone proves nothing.
static bool download( const OFFER& aOffer, const wxString& aFile, const wxString& aVersion,
                      PROGRESS_REPORTER* aReporter )
{
    if( pathExists( aFile ) )
    {
        if( fileSize( aFile ) == aOffer.size )
            return false;

        removeFile( aFile );
    }

    const wxString partPath = aFile + wxS( ".part" );

    if( fileSize( partPath ) > aOffer.size )
        removeFile( partPath );

    uint64_t have = fileSize( partPath );
    uint64_t best = have;        // the most there has been of it: only more than that is progress
    bool     fresh = have == 0;
    int      idle = 0;           // tries in a row that brought nothing new
    bool     began = false;
    wxString shown;

    for( int round = 0; have < aOffer.size; round++ )
    {
        PART_FILE part;
        part.path = partPath;
        part.whole = aOffer.size;
        part.have = have;
        part.asked = have;

        KICAD_CURL_EASY curl;
        part.curl = curl.GetCurl();
        curl.SetURL( aOffer.url );
        curl.SetStallTimeout( 1024, 60 );   // a big file may take long, but it has to move

        curl_easy_setopt( part.curl, CURLOPT_WRITEFUNCTION, PART_FILE::Body );
        curl_easy_setopt( part.curl, CURLOPT_WRITEDATA, &part );
        curl_easy_setopt( part.curl, CURLOPT_HEADERFUNCTION, PART_FILE::Header );
        curl_easy_setopt( part.curl, CURLOPT_HEADERDATA, &part );
        curl_easy_setopt( part.curl, CURLOPT_ACCEPT_ENCODING, nullptr );   // the file's own bytes, not a packed form

        const std::string from = std::to_string( have ) + "-";

        if( have > 0 )
            curl_easy_setopt( part.curl, CURLOPT_RANGE, from.c_str() );

        auto showProgress = [&]()
        {
            wxString text = wxString::Format( _( "Downloading Junction %s: %d of %d MB" ), aVersion,
                                              static_cast<int>( part.have >> 20 ),
                                              static_cast<int>( aOffer.size >> 20 ) );

            if( aReporter && text != shown )
            {
                shown = text;
                aReporter->Report( text );
                aReporter->SetCurrentProgress( static_cast<double>( part.have ) / aOffer.size );
            }
        };

        long     status = 0;
        CURLcode result = transfer( curl, { "Accept: application/octet-stream" }, &status, aReporter, showProgress );

        part.out.close();
        have = part.have;
        fresh |= part.startedOver;

        if( part.diskError || ( have > 0 && fileSize( partPath ) != have ) )
        {
            throw NOT_STAGED{ wxString::Format( _( "The download of Junction %s could not be saved: the disk may be "
                                                   "full." ), aVersion ) };
        }

        if( part.tooLong )
        {
            removeFile( partPath );
            throw NOT_STAGED{ wxString::Format( _( "The download of Junction %s is not the file it should be." ),
                                                aVersion ) };
        }

        if( have == aOffer.size )
            break;

        wxLogTrace( traceUpdate, wxS( "download try %d: %s, status %ld, %llu of %llu bytes" ), round,
                    wxString::FromUTF8( curl_easy_strerror( result ) ), status, (unsigned long long) have,
                    (unsigned long long) aOffer.size );

        if( part.misfit || status == 416 )
        {
            // Nothing that can be gone on from
            removeFile( partPath );
            have = 0;
            fresh = true;
        }
        else if( result == CURLE_OK && status >= 400 && status < 500 && status != 408 && status != 429 )
        {
            throw NOT_STAGED{ wxString::Format( _( "The download of Junction %s is not there (error %ld)." ), aVersion,
                                                status ) };
        }

        if( have > best )
        {
            best = have;
            idle = 0;
            began = true;
        }

        // A connection that is lost on the way (a laptop that is carried elsewhere) may take minutes to come back; one
        // that does not even begin is not worth waiting for that long.
        static const int pauses[] = { 1, 5, 15, 30, 60 };

        if( idle >= ( began ? 5 : 2 ) || round >= 40 )
        {
            if( result != CURLE_OK )
                throw NOT_STAGED{ wxString::Format( _( "The download of Junction %s stopped: %s." ), aVersion,
                                                    wxString::FromUTF8( curl_easy_strerror( result ) ) ) };

            throw NOT_STAGED{ wxString::Format( _( "The download of Junction %s stopped before its end (status %ld)." ),
                                                aVersion, status ) };
        }

        pauseFor( pauses[idle++] * 1000, aReporter );
    }

    // A virus scanner may hold on to a file this big for longer than to a small one.
    for( int i = 0; !replaceFile( partPath, aFile ); i++ )
    {
        if( i == 10 )
            throw NOT_STAGED{ wxString::Format( _( "The download of Junction %s could not be saved." ), aVersion ) };

        pauseFor( 1000, aReporter );
    }

    return fresh;
}


// ------------------------------------------------------------------------------------------------- staging

/// Stops when there is no room for the update, before anything is downloaded: aDownload bytes in Dir(), and aUnpacked
/// where Junction is.
static void checkSpace( const wxString& aVersion, const wxString& aTarget, uint64_t aDownload, uint64_t aUnpacked )
{
#ifdef __WXMSW__
    const wxString place = wxFileName( aTarget ).GetPath();
#else
    const wxString place = aTarget;
#endif

    std::error_code                   noCache, noApp;
    const std::filesystem::space_info cache = std::filesystem::space( fsPath( DESKTOP_UPDATE::Dir() ), noCache );
    const std::filesystem::space_info app = std::filesystem::space( fsPath( place ), noApp );

    auto need = [&]( uint64_t aBytes, uint64_t aAvailable )
    {
        if( aAvailable < aBytes )
        {
            throw NOT_STAGED{ wxString::Format( _( "Junction %s needs %d MB of free disk space for its update, and "
                                                   "there are %d MB." ),
                                                aVersion, static_cast<int>( aBytes >> 20 ),
                                                static_cast<int>( aAvailable >> 20 ) ) };
        }
    };

    // One disk, or two volumes that share their free space, as macOS has them: their sizes are the same, and so is what
    // is free but for what was written in between.
    if( !noCache && !noApp && cache.capacity == app.capacity
        && std::max( cache.available, app.available ) - std::min( cache.available, app.available ) < ( 16 << 20 ) )
    {
        need( aDownload + aUnpacked, app.available );
        return;
    }

    if( !noCache )
        need( aDownload, cache.available );

    if( !noApp )
        need( aUnpacked, app.available );
}


/// What prepare-update said: the last line of its output that is a JSON object with "ok" in it.
static nlohmann::json lastAnswer( const wxString& aLog )
{
    nlohmann::json answer = nlohmann::json::object();
    std::string    text, line;

    readFile( aLog, text );
    std::istringstream lines( text );

    while( std::getline( lines, line ) )
    {
        nlohmann::json json = nlohmann::json::parse( line, nullptr, false );

        if( json.is_object() && json.contains( "ok" ) )
            answer = json;
    }

    return answer;
}


/// Runs the helper until it ends, or until this should stop: then it is left to finish by itself.
static long runHelper( const std::vector<wxString>& aArgs, const wxString& aLog, PROGRESS_REPORTER* aReporter )
{
    HELPER     helper;
    const auto end = std::chrono::steady_clock::now() + std::chrono::minutes( 30 );

    if( !helper.Start( aArgs, aLog ) )
        return -1;

    while( !helper.Ended( POLL_MS ) )
    {
        checkCancelled( aReporter );

        if( std::chrono::steady_clock::now() > end )
            return -1;
    }

    return helper.ExitCode();
}


/// Has the helper check the release file and get it ready for aTarget.  Returns why it could not, or an empty string.
/// aRefused: because it is not the file the server signed for.
static wxString prepare( const wxString& aVersion, const wxString& aTarget, bool* aRefused,
                         PROGRESS_REPORTER* aReporter )
{
    const wxString dir = inDir( aVersion );
    const wxString log = inVersion( aVersion, wxS( "prepare.log" ) );

    *aRefused = false;
    report( wxString::Format( _( "Checking Junction %s" ), aVersion ), aReporter );

    long code = runHelper( { wxS( "prepare-update" ), dir, wxS( "--platform" ), DESKTOP_UPDATE::Platform(),
                             wxS( "--target" ), aTarget },
                           log, aReporter );

    nlohmann::json answer = lastAnswer( log );

    // Either will do: something else in this process may have taken the exit code.
    if( ( code == 0 || flagOf( answer, "ok" ) ) && isPrepared( aVersion, aTarget ) )
        return wxEmptyString;

    wxString why = textOf( answer, "error" );

    if( why.IsEmpty() )
    {
        why = wxString::Format( _( "Junction %s could not be checked (junction-engine-host ended with %ld)." ),
                                aVersion, code );
    }

    // It may be the file, or something about this computer.  This looks at the file alone, and ends with 1 when that is
    // the trouble.
    *aRefused = runHelper( { wxS( "verify-update" ), dir, wxS( "--platform" ), DESKTOP_UPDATE::Platform() },
                           inVersion( aVersion, wxS( "verify.log" ) ), aReporter )
                == 1;

    return why;
}


/// Downloads the release and has it checked and unpacked.
static void makeReady( const wxString& aVersion, const OFFER& aOffer, const wxString& aFile, const wxString& aTarget,
                       PROGRESS_REPORTER* aReporter )
{
    const uint64_t there = std::min( std::max( fileSize( aFile ), fileSize( aFile + wxS( ".part" ) ) ), aOffer.size );
    const uint64_t spare = 32 << 20;

    // Unpacked, a release is 2.6 (Linux) to 4.1 times (Windows, where the installer does it) the size of its download,
    // and the old version stays until the new one is in its place.
#ifdef __WXMSW__
    const uint64_t unpacked = aOffer.size * 9 / 2;
#else
    const uint64_t unpacked = aOffer.size * 7 / 2;   // what prepare-update asks for as well
#endif

    checkSpace( aVersion, aTarget, aOffer.size - there + spare, unpacked + spare );

    for( int round = 0;; round++ )
    {
        bool     fresh = download( aOffer, aFile, aVersion, aReporter );
        bool     refused = false;
        wxString why = prepare( aVersion, aTarget, &refused, aReporter );

        if( why.IsEmpty() )
            return;

        wxLogTrace( traceUpdate, wxS( "Junction %s is not ready: %s" ), aVersion, why );

        if( refused )
        {
            removeFile( aFile );

            // What an earlier try had left may be to blame: once more, all of it
            if( !fresh && round == 0 )
                continue;
        }

        STATE   state;
        auto    trouble = state.json.find( "trouble" );
        int64_t count = 0;

        if( trouble != state.json.end() && textOf( *trouble, "version" ) == aVersion )
            count = numberOf( *trouble, "count" );

        state.json["trouble"] = { { "version", utf8( aVersion ) }, { "count", count + 1 }, { "why", utf8( why ) } };
        state.Write();
        throw NOT_STAGED{ why };
    }
}


/// The steps of DESKTOP_UPDATE::Stage().  Returns when aVersion is staged, else throws NOT_STAGED.
static void stage( const wxString& aVersion, PROGRESS_REPORTER* aReporter, bool aByHand )
{
    const wxString target = installTarget();
    wxString       why;

    if( !DESKTOP_UPDATE::CanInstallHere( &why ) )
        throw NOT_STAGED{ why };

    if( !isVersionName( aVersion ) )
        throw NOT_STAGED{ wxString::Format( _( "\"%s\" is not a version of Junction." ), aVersion ) };

    if( !makeDir( DESKTOP_UPDATE::Dir() ) )
        throw NOT_STAGED{ wxString::Format( _( "The folder %s could not be made." ), DESKTOP_UPDATE::Dir() ) };

    // ---- one Junction at a time: the others find it staged when this one is done
    STAGING   staging;
    FILE_LOCK lock;

    while( true )
    {
        bool             created = false;
        FILE_LOCK::STATE got = lock.Acquire( inDir( STAGE_LOCK ), created );

        if( got == FILE_LOCK::STATE::NONE )
            throw NOT_STAGED{ wxString::Format( _( "Junction cannot write to %s." ), DESKTOP_UPDATE::Dir() ) };

        if( got != FILE_LOCK::STATE::BUSY )   // a disk without locks is no reason not to update
            break;

        report( _( "Another Junction window is downloading the update" ), aReporter );
        pauseFor( 500, aReporter );
    }

    // A helper that is installing now is using these files.
    for( int waited = 0; isHeld( INSTALL_LOCK ); waited += 500 )
    {
        if( waited >= 60000 )
            throw NOT_STAGED{ _( "Another update is being installed." ) };

        pauseFor( 500, aReporter );
    }

    // ---- what is known about this version
    {
        STATE      state;
        const bool same = textOf( state.json, "version" ) == aVersion;

        if( aByHand )
        {
            state.json.erase( "trouble" );

            if( same )
            {
                state.json["by_hand"] = true;
                state.json["attempts"] = 0;
                state.json["interrupted"] = 0;
            }

            state.Write();
        }

        if( same && gaveUp( state.json ) )
        {
            wxString last = textOf( state.json, "last_error" );
            throw NOT_STAGED{ last.IsEmpty() ? wxString::Format( _( "Junction %s could not be installed." ), aVersion )
                                             : last };
        }

        if( same && isReady( state.json ) )
            return;

        auto trouble = state.json.find( "trouble" );

        if( trouble != state.json.end() && textOf( *trouble, "version" ) == aVersion
            && numberOf( *trouble, "count" ) >= MAX_TROUBLE )
        {
            throw NOT_STAGED{ textOf( *trouble, "why" ) };
        }
    }

    // ---- what the server offers
    const OFFER    offer = fetchOffer( aVersion, aReporter );
    const wxString release = inVersion( aVersion, offer.file );
    const wxString manifestPath = inVersion( aVersion, wxS( "update.json" ) );
    const wxString signaturePath = inVersion( aVersion, wxS( "update.sig" ) );

    // A release that was replaced under the same number is not the file an earlier try began with.
    nlohmann::json earlier = readJson( manifestPath );

    if( !earlier.empty()
        && ( bytesOf( earlier, "sha256" ) != offer.sha256 || textOf( earlier, "file" ) != offer.file ) )
    {
        removeVersion( aVersion );
    }

    if( !makeDir( inDir( aVersion ) ) )
        throw NOT_STAGED{ wxString::Format( _( "The folder %s could not be made." ), inDir( aVersion ) ) };

    auto writeWhenDifferent = [&]( const wxString& aPath, const std::string& aText )
    {
        std::string there;

        if( ( !readFile( aPath, there ) || there != aText ) && !writeFile( aPath, aText ) )
            throw NOT_STAGED{ wxString::Format( _( "Junction cannot write to %s." ), aPath ) };
    };

    writeWhenDifferent( manifestPath, offer.manifest );
    writeWhenDifferent( signaturePath, offer.signature + "\n" );

    // ---- download, check and unpack, unless a run of the helper that an earlier quit left behind has done it since
    if( !isPrepared( aVersion, target ) )
        makeReady( aVersion, offer, release, target, aReporter );

    // ---- it is ready
    {
        STATE      state;
        const bool same = textOf( state.json, "version" ) == aVersion;

        // Junction is quitting and an older release, staged before, is being installed: this one's turn is next time.
        if( s_installing )
            throw NOT_STAGED{ _( "The update was cancelled." ) };

        nlohmann::json ready = { { "version", utf8( aVersion ) },
                                 { "target", utf8( target ) },
                                 { "ready", true },
                                 { "by_hand", aByHand || ( same && flagOf( state.json, "by_hand" ) ) },
                                 { "attempts", same ? numberOf( state.json, "attempts" ) : 0 },
                                 { "interrupted", same ? numberOf( state.json, "interrupted" ) : 0 },
                                 { "started", false },
                                 { "last_error", same ? bytesOf( state.json, "last_error" ) : std::string() } };
        state.json = ready;

        if( !state.Write() )
            throw NOT_STAGED{ wxString::Format( _( "Junction cannot write to %s." ), DESKTOP_UPDATE::Dir() ) };
    }

    // Only now the older ones go: until here the one that was staged before could still be installed.
    const wxString copy = textOf( readJson( inVersion( aVersion, wxS( "prepared.json" ) ) ), "new" );

    for( const wxString& other : versionFolders() )
    {
        if( other != aVersion )
            removeVersion( other, copy );
    }
}


bool DESKTOP_UPDATE::Stage( const wxString& aVersion, PROGRESS_REPORTER* aReporter, wxString* aError, bool aByHand )
{
    wxString why;

    try
    {
        stage( aVersion, aReporter, aByHand );
        wxLogTrace( traceUpdate, wxS( "Junction %s is staged in %s" ), aVersion, Dir() );
        return true;
    }
    catch( const NOT_STAGED& e )
    {
        why = e.why;
    }
    catch( const std::exception& e )
    {
        why = wxString::Format( _( "The update could not be got ready: %s." ), wxString::FromUTF8( e.what() ) );
    }

    wxLogTrace( traceUpdate, wxS( "Junction %s is not staged: %s" ), aVersion, why );

    if( aError )
        *aError = why;

    return false;
}


// ------------------------------------------------------------------------------------------------- the last install

/// Removes what nobody needs any more: versions that are not newer than this program, files whose writing was cut
/// short, and what the first version of this updater kept straight in Dir().  A newer version's download stays.
static void tidy()
{
    static const std::vector<wxString> keep = { STATE_JSON,  STATE_LOCK,  STAGE_LOCK, INSTALL_LOCK,
                                                INSTALL_LOG, RESULT_JSON, RELAUNCH,   HOST_COPY };

    for( const wxString& version : versionFolders() )
    {
        if( !isNewer( version ) )
            removeVersion( version );
    }

    std::vector<std::filesystem::path> folders;

    {
        STATE           state; // so that no other Junction is in the middle of writing it
        std::error_code ec;

        for( std::filesystem::directory_iterator it( fsPath( DESKTOP_UPDATE::Dir() ), ec ), end; !ec && it != end; )
        {
            const std::filesystem::path path = it->path();
            const wxString              name( path.filename().c_str() );
            std::error_code             unknown;
            const bool                  folder = it->is_directory( unknown ) && !it->is_symlink( unknown );

            it.increment( ec );

            if( isVersionName( name ) || std::find( keep.begin(), keep.end(), name ) != keep.end() )
                continue;

            if( folder )
                folders.push_back( path );
            else
                std::filesystem::remove( path, unknown );
        }
    }

    // Such as the old version that the helper set aside: that takes a while, and the quit waits for the state's lock.
    for( const std::filesystem::path& path : folders )
    {
        std::error_code ec;
        std::filesystem::remove_all( path, ec );
    }
}


/// Reads what the last install left into aResult and brings the state up to date with it.
static void readResult( DESKTOP_UPDATE::RESULT& aResult )
{
    using OUTCOME = DESKTOP_UPDATE::RESULT::OUTCOME;

    STATE          state;
    const wxString current = DESKTOP_UPDATE::CurrentVersion();
    const wxString version = textOf( state.json, "version" );
    nlohmann::json left = readJson( inDir( RESULT_JSON ) );
    bool           started = flagOf( state.json, "started" );

    removeFile( inDir( RESULT_JSON ) );

    if( textOf( left, "version" ) != version && textOf( left, "version" ) != current )
        left = nlohmann::json::object();

    if( !left.empty() )
        started = true;
    else if( started && state.json.contains( "answer" ) )   // it said so before Junction closed, and went no further
        left = state.json["answer"];

    const wxString outcome = textOf( left, "outcome" );
    wxString       message = textOf( left, "message" );

    wxLogTrace( traceUpdate, wxS( "this is %s; %s was %s: %s %s" ), current, version,
                started ? wxS( "being installed" ) : wxS( "not being installed" ), outcome, message );

    if( !isVersionName( version ) || state.json.contains( "file" ) || !isNewer( version ) )
    {
        // The release that was staged is this program, or something else took its place; or it was staged by the first
        // version of this updater, which kept other things in other places.
        if( textOf( left, "version" ) == current ? outcome == wxS( "installed" )
                                                 : started && version == current && outcome.IsEmpty() )
        {
            aResult.outcome = OUTCOME::INSTALLED;
            aResult.version = current;
        }

        state.json = nlohmann::json::object();
        state.Write();
        return;
    }

    if( !started )
        return;

    int64_t failed = numberOf( state.json, "attempts" );
    int64_t interrupted = numberOf( state.json, "interrupted" );

    if( outcome == wxS( "busy" ) )
    {
        // Another program of this installation was open.  It tries again the next time, as often as it takes.
    }
    else if( outcome.IsEmpty() )
    {
        // The computer went off, or the helper was stopped with everything else at the end of the session.
        if( ++interrupted >= MAX_INTERRUPTED )
        {
            aResult.outcome = OUTCOME::FAILED;
            message = _( "It was stopped every time before it was done." );
        }
    }
    else
    {
        failed++;
        aResult.outcome = outcome == wxS( "declined" ) ? OUTCOME::DECLINED : OUTCOME::FAILED;

        if( outcome == wxS( "declined" ) )
            message = _( "Windows was not given permission to install it." );
        else if( outcome == wxS( "installed" ) )   // a release that is not the version it says it is
            message = wxString::Format( _( "This is still Junction %s after installing it." ), current );
        else if( message.IsEmpty() )
            message = _( "The install stopped." );
    }

    state.json.erase( "answer" );
    state.json["started"] = false;
    state.json["attempts"] = failed;
    state.json["interrupted"] = interrupted;

    if( aResult.outcome != OUTCOME::NONE )
    {
        aResult.version = version;
        aResult.message = message;
        aResult.gaveUp = gaveUp( state.json );
        state.json["last_error"] = utf8( message );
    }

    if( aResult.gaveUp )
        state.json["ready"] = false;

    state.Write();
}


DESKTOP_UPDATE::RESULT DESKTOP_UPDATE::TakeLastResult()
{
    RESULT result;

    try
    {
        if( !pathExists( Dir() ) || !isOurs( readJson( inDir( STATE_JSON ) ) ) )
            return result;

        // An install that is still under way tells its result to the start after it.  One that has a result is only
        // clearing up: it has just opened this Junction.
        for( int waited = 0; isHeld( INSTALL_LOCK ); waited += POLL_MS )
        {
            if( !pathExists( inDir( RESULT_JSON ) ) || waited >= 5000 )
                return result;

            sleepMs( POLL_MS );
        }

        readResult( result );

        // Then the files nobody needs any more; not while another Junction is downloading
        STAGING   staging;
        FILE_LOCK lock;
        bool      created = false;

        if( lock.Acquire( inDir( STAGE_LOCK ), created ) != FILE_LOCK::STATE::BUSY )
        {
            if( result.gaveUp )
                removeVersion( result.version );

            tidy();
        }
    }
    catch( const std::exception& e )
    {
        wxLogTrace( traceUpdate, wxS( "reading what the last install left: %s" ), wxString::FromUTF8( e.what() ) );
    }

    return result;
}


// ------------------------------------------------------------------------------------------------- install

/// Asks the helper that is installing to open Junction with aArgs when it is done.  False when it is too late for that,
/// or when it was asked long ago and nothing has come of it.
static bool askToRelaunch( const std::vector<wxString>& aArgs )
{
#ifdef __WXMSW__
    const double patience = 300;   // seconds.  The installer shows a window, so the person sees what is going on.
#else
    const double patience = 30;    // a swap of two folders, once Junction has quit
#endif

    const wxString                  path = inDir( RELAUNCH );
    std::error_code                 ec;
    std::filesystem::file_time_type first = std::filesystem::last_write_time( fsPath( path ), ec );
    const bool                      asked = !ec;

    if( asked )
    {
        double age = std::chrono::duration<double>( std::filesystem::file_time_type::clock::now() - first ).count();

        if( age < 0 || age > patience )
        {
            removeFile( path );
            return false;
        }
    }

    nlohmann::json args = nlohmann::json::array();

    for( const wxString& arg : aArgs )
    {
        // The Junction that opens has another current folder than this one.
        wxFileName file( arg );

        if( !arg.StartsWith( wxS( "-" ) ) && file.IsRelative() && pathExists( arg ) && file.MakeAbsolute() )
            args.push_back( utf8( file.GetFullPath() ) );
        else
            args.push_back( utf8( arg ) );
    }

    if( !writeFile( path, args.dump( -1, ' ', false, nlohmann::json::error_handler_t::replace ) ) )
        return false;

    if( asked )   // the patience counts from the first time
        std::filesystem::last_write_time( fsPath( path ), first, ec );

    // The helper looks for the file after it has written its result, and once more after it has let go of the lock.
    // When it is past that, the file is still there, and can be taken back.
    if( ( !isHeld( INSTALL_LOCK ) || pathExists( inDir( RESULT_JSON ) ) ) && removeFile( path ) )
        return false;

    return true;
}


bool DESKTOP_UPDATE::HandOverToInstall( const std::vector<wxString>& aArgs )
{
    try
    {
        // With a result it is only clearing up, and may just have opened this Junction.
        if( !isHeld( INSTALL_LOCK ) || pathExists( inDir( RESULT_JSON ) )
            || !isOurs( readJson( inDir( STATE_JSON ) ) ) )
        {
            return false;
        }

        return askToRelaunch( aArgs );
    }
    catch( const std::exception& )
    {
        return false;
    }
}


/// The program that installs.  On Windows a copy: the installer replaces the one that is installed, which Windows does
/// not allow while it runs.
static wxString installingProgram()
{
    wxString host = ENGINE_BUNDLES::HostExecutable();

#ifdef __WXMSW__
    wxString copy = inDir( HOST_COPY );

    for( int i = 0; !host.IsEmpty() && i < 10; i++ )
    {
        if( CopyFileW( host.wc_str(), copy.wc_str(), FALSE ) )
            return copy;

        Sleep( 100 );
    }

    return wxEmptyString;
#else
    return host;
#endif
}


/// The one line the helper says before it waits for Junction to end: "started", "busy", "declined" or "failed <why>".
static wxString handshake( HELPER& aHelper )
{
    const auto  begin = std::chrono::steady_clock::now();
    std::string said;

#ifdef __WXMSW__
    // Its permission prompt, and then the installer's window, may come to the front.
    AllowSetForegroundWindow( aHelper.Pid() );
#endif

    while( said.find( '\n' ) == std::string::npos && aHelper.Read( said, POLL_MS ) )
    {
#ifdef __WXMSW__
        // The prompt is up as long as the person needs to answer it.  It belongs to our window, which has to go on
        // answering Windows meanwhile; what the person does in it is not looked at any more.
        if( wxEventLoopBase* loop = wxEventLoopBase::GetActive() )
            loop->YieldFor( wxEVT_CATEGORY_UI );
#else
        // It has nothing to ask here, so this takes a moment.  A computer that is too busy for that is no reason to
        // stay open: how it ends is in the result.
        if( std::chrono::steady_clock::now() - begin > std::chrono::seconds( 15 ) )
            return wxS( "started" );
#endif
    }

    wxUnusedVar( begin );
    return wxString::FromUTF8( said ).BeforeFirst( '\n' ).Trim();
}


static bool installOnExit( bool aEnabled, wxWindow* aWindow )
{
    const bool relaunch = s_relaunch;

    if( !DESKTOP_UPDATE::StagedVersion() )
        return false;

    if( !aEnabled && !relaunch && !flagOf( readJson( inDir( STATE_JSON ) ), "by_hand" ) )
        return false;

#ifdef __WXMSW__
    const bool asksFirst = true;

    // Windows is shutting down or signing out: it would not wait for an answer to the permission prompt
    if( Pgm().IsSessionEnding() )
        return false;
#else
    const bool asksFirst = false;
#endif

    // Another copy of Junction is getting its own release ready with these files.
    if( isHeld( STAGE_LOCK ) && s_staging == 0 )
        return false;

    // Another Junction is installing already.  One that only looks whether somebody is has the lock for a moment.
    if( isHeld( INSTALL_LOCK ) && ( sleepMs( 2 * POLL_MS ), isHeld( INSTALL_LOCK ) ) )
    {
        if( relaunch )
            askToRelaunch( {} );

        return false;
    }

    // After Restart Now the helper goes ahead where it does not have to ask for permission first: it sees for itself
    // that something is open, leaves everything as it is, and opens Junction again as the person expects.
    if( ( asksFirst || !relaunch ) && !DESKTOP_UPDATE::OtherProgramsOpen().empty() )
        return false;

    const wxString program = installingProgram();
    wxString       version;
    bool           wasStarted = false;

    {
        STATE state;
        version = textOf( state.json, "version" );   // Stage() may have finished a newer one in between
        wasStarted = flagOf( state.json, "started" );

        if( !isReady( state.json ) )
            return false;

        // Before the helper starts: when nothing more is heard of it, that has to be counted, or it goes on for ever.
        s_installing = true;
        state.json["started"] = true;
        state.json.erase( "answer" );

        if( !state.Write() )
            return false;
    }

    removeFile( inDir( RESULT_JSON ) );

    std::vector<wxString> args = { wxS( "install-update" ),
                                   DESKTOP_UPDATE::Dir(),
                                   wxS( "--platform" ),
                                   DESKTOP_UPDATE::Platform(),
                                   wxS( "--target" ),
                                   installTarget(),
                                   wxS( "--version" ),
                                   version,
                                   wxS( "--wait-pid" ),
                                   wxString::Format( wxS( "%lu" ), wxGetProcessId() ) };

    if( relaunch )
        args.push_back( wxS( "--relaunch" ) );

#ifdef __WXMSW__
    if( aWindow )
    {
        args.push_back( wxS( "--window" ) );
        args.push_back( wxString::Format( wxS( "%llu" ), (unsigned long long) (uintptr_t) aWindow->GetHandle() ) );
    }
#else
    wxUnusedVar( aWindow );
#endif

    HELPER   helper;
    wxString said;

    if( helper.StartTalking( program, args, inDir( INSTALL_LOG ) ) )
        said = handshake( helper );
    else
        said = wxS( "failed " ) + _( "The program that installs it could not be started." );

    wxLogTrace( traceUpdate, wxS( "installing Junction %s: %s" ), version, said );

    if( said == wxS( "started" ) )
        return true;

    wxString why;
    wxString outcome = said.BeforeFirst( ' ', &why );
    STATE    state;

    if( outcome == wxS( "busy" ) )
    {
        // Another one has begun since we looked: its result is the one that counts.
        state.json["started"] = wasStarted;
        state.Write();

        if( relaunch )
            askToRelaunch( {} );

        return false;
    }

    if( outcome != wxS( "declined" ) && outcome != wxS( "failed" ) )
    {
        outcome = wxS( "failed" );
        why = _( "The program that installs it stopped." );
    }

    // For the next start to tell, in case the helper itself has left nothing
    state.json["answer"] = { { "outcome", utf8( outcome ) }, { "message", utf8( why ) } };
    state.Write();
    return false;
}


bool DESKTOP_UPDATE::InstallOnExit( bool aEnabled, wxWindow* aWindow )
{
    try
    {
        return installOnExit( aEnabled, aWindow );
    }
    catch( const std::exception& e )
    {
        wxLogTrace( traceUpdate, wxS( "installing on exit: %s" ), wxString::FromUTF8( e.what() ) );
        return false;
    }
}
