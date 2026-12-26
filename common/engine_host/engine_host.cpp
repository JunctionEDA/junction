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

#include <engine_host/engine_host.h>

#include <paths.h>
#include <progress_reporter.h>
#include <thread_pool.h>
#include <kicad_curl/kicad_curl.h>
#include <kicad_curl/kicad_curl_easy.h>

#include <wx/dir.h>
#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/log.h>
#include <wx/process.h>
#include <wx/stdpaths.h>
#include <wx/stream.h>
#include <wx/utils.h>
#include <wx/datetime.h>
#include <wx/translation.h>

#ifdef _WIN32
#include <windows.h>
#else
#include <spawn.h>
#include <sys/wait.h>
#include <fcntl.h>
#include <unistd.h>
extern char** environ;
#endif

#include <atomic>
#include <fstream>
#include <mutex>
#include <sstream>

static const wxChar* traceEngine = wxT( "JUNCTION_ENGINE" );

#ifndef JUNCTION_ENGINE_BUILT
#define JUNCTION_ENGINE_BUILT ""
#endif

#define ENGINE_QUERY_ENDPOINT "https://junctioneda.com/api/desktop/engine"

static std::mutex s_stateMutex;


/// Run a program and wait for it, its output (stdout and stderr) going to aLog.  Unlike wxExecute this is safe off
/// the main thread (the engine check runs in the background; wxExecute there crashed on macOS).
/// @return the exit code, or -1 when it could not be started.
static long runAndWait( const std::vector<wxString>& aArgv, const wxString& aLog )
{
#ifdef _WIN32
    wxString cmd;

    for( const wxString& a : aArgv )
        cmd << ( cmd.IsEmpty() ? wxS( "" ) : wxS( " " ) ) << wxS( "\"" ) << a << wxS( "\"" );

    SECURITY_ATTRIBUTES sa = { sizeof( sa ), nullptr, TRUE };
    HANDLE log = CreateFileW( aLog.wc_str(), GENERIC_WRITE, FILE_SHARE_READ, &sa, CREATE_ALWAYS,
                              FILE_ATTRIBUTE_NORMAL, nullptr );

    if( log == INVALID_HANDLE_VALUE )
        return -1;

    STARTUPINFOW si = {};
    si.cb = sizeof( si );
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = GetStdHandle( STD_INPUT_HANDLE );
    si.hStdOutput = log;
    si.hStdError = log;

    PROCESS_INFORMATION pi = {};
    std::wstring        line = cmd.ToStdWstring();
    BOOL ok = CreateProcessW( nullptr, line.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si,
                              &pi );
    CloseHandle( log );

    if( !ok )
        return -1;

    WaitForSingleObject( pi.hProcess, INFINITE );
    DWORD code = 1;
    GetExitCodeProcess( pi.hProcess, &code );
    CloseHandle( pi.hProcess );
    CloseHandle( pi.hThread );
    return (long) code;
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
    posix_spawn_file_actions_addopen( &actions, 1, logPath.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644 );
    posix_spawn_file_actions_adddup2( &actions, 1, 2 );

    pid_t pid = 0;
    int   err = posix_spawn( &pid, argv[0], &actions, nullptr, argv.data(), environ );
    posix_spawn_file_actions_destroy( &actions );

    if( err != 0 )
        return -1;

    int status = 0;

    while( waitpid( pid, &status, 0 ) < 0 )
    {
        if( errno != EINTR )
            return -1;
    }

    return WIFEXITED( status ) ? WEXITSTATUS( status ) : -1;
#endif
}


// ------------------------------------------------------------------------------------------- ENGINE_BUNDLES

long ENGINE_BUNDLES::RunAndWait( const std::vector<wxString>& aArgv, const wxString& aLog )
{
    return runAndWait( aArgv, aLog );
}


wxString ENGINE_BUNDLES::BuiltInEngineDate()
{
    return wxString::FromUTF8( JUNCTION_ENGINE_BUILT );
}


wxString ENGINE_BUNDLES::StateDir()
{
    wxFileName dir( PATHS::GetUserCachePath(), wxEmptyString );
    dir.AppendDir( wxS( "engine" ) );
    return dir.GetPath();
}


wxString ENGINE_BUNDLES::HostExecutable()
{
    if( wxGetEnv( wxS( "JX_ENGINE_HOST" ), nullptr ) )
    {
        wxString p;
        wxGetEnv( wxS( "JX_ENGINE_HOST" ), &p );
        return wxFileName::FileExists( p ) ? p : wxString();
    }

    wxString host = PATHS::ResolveSiblingExecutable( wxS( "junction-engine-host" ) );

#ifdef __WXMAC__
    // pcbnew.app and the other standalone editors sit in KiCad.app/Contents/Applications; the host is in
    // KiCad.app/Contents/MacOS
    if( host.IsEmpty() )
    {
        wxString exe = wxStandardPaths::Get().GetExecutablePath();
        int      at = exe.Find( wxS( "/Contents/Applications/" ) );

        if( at != wxNOT_FOUND )
        {
            wxFileName main( exe.Left( at ) + wxS( "/Contents/MacOS" ), wxS( "junction-engine-host" ) );

            if( main.FileExists() )
                host = main.GetFullPath();
        }
    }
#endif

    return host;
}


nlohmann::json ENGINE_BUNDLES::ReadState()
{
    std::lock_guard<std::mutex> lock( s_stateMutex );
    wxFileName                  fn( StateDir(), wxS( "state.json" ) );

    try
    {
        std::ifstream in( fn.GetFullPath().fn_str() );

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


void ENGINE_BUNDLES::WriteState( const nlohmann::json& aState )
{
    std::lock_guard<std::mutex> lock( s_stateMutex );
    wxFileName                  fn( StateDir(), wxS( "state.json" ) );

    if( !wxFileName::DirExists( StateDir() ) )
        wxFileName::Mkdir( StateDir(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

    wxString tmp = fn.GetFullPath() + wxS( ".tmp" );

    {
        std::ofstream out( tmp.fn_str(), std::ios::trunc );
        out << aState.dump( 2 );
    }

    wxRenameFile( tmp, fn.GetFullPath(), true );
}


static std::optional<ENGINE_BUNDLES::BUNDLE> readBundle( const wxString& aDir )
{
    wxFileName fn( aDir, wxS( "manifest.json" ) );

    try
    {
        std::ifstream in( fn.GetFullPath().fn_str() );

        if( !in.good() )
            return std::nullopt;

        nlohmann::json         m = nlohmann::json::parse( in );
        ENGINE_BUNDLES::BUNDLE b;

        b.dir = aDir;
        b.version = wxString::FromUTF8( m.value( "version", std::string() ) );
        b.built = wxString::FromUTF8( m.value( "built", std::string() ) );

        if( m.value( "abi", 0 ) != ENGINE_BUNDLES::BOARD_ABI
            || m.value( "sch_abi", 0 ) != ENGINE_BUNDLES::SCHEMATIC_ABI )
            return std::nullopt;

        return b;
    }
    catch( ... )
    {
        return std::nullopt;
    }
}


std::optional<ENGINE_BUNDLES::BUNDLE> ENGINE_BUNDLES::Installed()
{
    nlohmann::json state = ReadState();
    std::string    active = state.value( "active", std::string() );

    if( active.empty() )
        return std::nullopt;

    wxFileName dir( StateDir(), wxEmptyString );
    dir.AppendDir( wxString::FromUTF8( active ) );

    return readBundle( dir.GetPath() );
}


std::optional<ENGINE_BUNDLES::BUNDLE> ENGINE_BUNDLES::Active()
{
    wxString forced;

    if( wxGetEnv( wxS( "JX_ENGINE_BUNDLE" ), &forced ) && !forced.IsEmpty() )
    {
        if( std::optional<BUNDLE> b = readBundle( forced ) )
            return b;

        wxLogTrace( traceEngine, wxS( "JX_ENGINE_BUNDLE %s is not a bundle for this desktop" ), forced );
        return std::nullopt;
    }

    if( !UseNewerEngines() || HostExecutable().IsEmpty() )
        return std::nullopt;

    std::optional<BUNDLE> b = Installed();

    if( !b )
        return std::nullopt;

    nlohmann::json state = ReadState();

    for( const auto& bad : state.value( "set_aside", nlohmann::json::array() ) )
    {
        if( bad.is_object() && wxString::FromUTF8( bad.value( "version", std::string() ) ) == b->version )
            return std::nullopt;
    }

    // Only an engine newer than the one this desktop was built with replaces it.
    if( b->built.IsEmpty() || b->built <= BuiltInEngineDate() )
        return std::nullopt;

    return b;
}


bool ENGINE_BUNDLES::UseNewerEngines()
{
    return ReadState().value( "use_newer_engines", true );
}


void ENGINE_BUNDLES::SetUseNewerEngines( bool aUse )
{
    nlohmann::json state = ReadState();
    state["use_newer_engines"] = aUse;
    WriteState( state );
}


void ENGINE_BUNDLES::SetAside( const wxString& aVersion, const wxString& aWhy )
{
    if( aVersion.IsEmpty() )
        return;

    nlohmann::json state = ReadState();
    nlohmann::json list = state.value( "set_aside", nlohmann::json::array() );

    list.push_back( { { "version", std::string( aVersion.ToUTF8() ) },
                      { "why", std::string( aWhy.ToUTF8() ) },
                      { "when", std::string( wxDateTime::Now().FormatISOCombined().ToUTF8() ) } } );

    // keep the last few
    while( list.size() > 8 )
        list.erase( list.begin() );

    state["set_aside"] = list;
    WriteState( state );
    wxLogTrace( traceEngine, wxS( "engine %s set aside: %s" ), aVersion, aWhy );
}


wxString ENGINE_BUNDLES::LastFailure()
{
    nlohmann::json list = ReadState().value( "set_aside", nlohmann::json::array() );

    if( list.empty() || !list.back().is_object() )
        return wxEmptyString;

    return wxString::Format( _( "Engine %s was set aside: %s" ),
                             wxString::FromUTF8( list.back().value( "version", std::string() ) ),
                             wxString::FromUTF8( list.back().value( "why", std::string() ) ) );
}


wxString ENGINE_BUNDLES::Describe()
{
    if( std::optional<BUNDLE> b = Active() )
    {
        if( wxGetEnv( wxS( "JX_ENGINE_BUNDLE" ), nullptr ) )
            return wxString::Format( _( "Engine %s (built %s) from %s" ), b->version, b->built.Left( 10 ), b->dir );

        return wxString::Format( _( "Newer engine %s (built %s), fetched from junctioneda.com" ), b->version,
                                 b->built.Left( 10 ) );
    }

    wxString builtIn = BuiltInEngineDate().Left( 10 );

    if( builtIn.IsEmpty() )
        return _( "Built-in engine" );

    return wxString::Format( _( "Built-in engine (built %s)" ), builtIn );
}


bool ENGINE_BUNDLES::Install( const wxString& aStagingDir, const BUNDLE& aBundle, wxString* aError )
{
    wxString safe;

    for( wxUniChar c : aBundle.version )
        safe += ( wxIsalnum( c ) || c == '.' || c == '-' || c == '_' ) ? c : wxUniChar( '_' );

    if( safe.IsEmpty() )
        safe = wxS( "engine" );

    wxFileName target( StateDir(), wxEmptyString );
    target.AppendDir( safe );

    if( target.DirExists() )
        wxFileName::Rmdir( target.GetPath(), wxPATH_RMDIR_RECURSIVE );

    if( !wxRenameFile( aStagingDir, target.GetPath(), false ) )
    {
        if( aError )
            *aError = wxString::Format( _( "Could not move %s into place" ), aStagingDir );

        return false;
    }

    nlohmann::json state = ReadState();
    std::string    previous = state.value( "active", std::string() );

    state["active"] = std::string( safe.ToUTF8() );
    state["installed"] = std::string( wxDateTime::Now().FormatISOCombined().ToUTF8() );
    WriteState( state );

    // the bundle before this one goes: only the newest is kept, and the desktop's own engine is the way back
    if( !previous.empty() && previous != std::string( safe.ToUTF8() ) )
    {
        wxFileName old( StateDir(), wxEmptyString );
        old.AppendDir( wxString::FromUTF8( previous ) );

        // only ever a folder inside the engine folder, by a name this code made
        if( old.GetPath().StartsWith( StateDir() ) && old.GetDirCount() > wxFileName( StateDir(), wxEmptyString ).GetDirCount() )
            wxFileName::Rmdir( old.GetPath(), wxPATH_RMDIR_RECURSIVE );
    }

    return true;
}


// ------------------------------------------------------------------------------------------- ENGINE_HOST

ENGINE_HOST::ENGINE_HOST( const wxString& aEngine ) :
        m_engine( aEngine ),
        m_process( nullptr ),
        m_pid( 0 ),
        m_engineStopped( false )
{
}


ENGINE_HOST::~ENGINE_HOST()
{
    Stop();
}


bool ENGINE_HOST::Start( const ENGINE_BUNDLES::BUNDLE& aBundle, const std::vector<wxString>& aRead,
                         const std::vector<wxString>& aWrite, wxString* aError )
{
    Stop();
    m_engineStopped = false;

    wxString exe = ENGINE_BUNDLES::HostExecutable();

    if( exe.IsEmpty() )
    {
        if( aError )
            *aError = _( "This build of Junction has no engine host." );

        return false;
    }

    wxFileName cache( ENGINE_BUNDLES::StateDir(), wxEmptyString );
    cache.AppendDir( wxS( "compiled" ) );

    std::vector<wxString> args = { exe, wxS( "run" ), wxS( "--bundle" ), aBundle.dir, wxS( "--engine" ), m_engine,
                                   wxS( "--abi" ),
                                   wxString::Format( wxS( "%d" ), m_engine == wxS( "board" )
                                                                          ? ENGINE_BUNDLES::BOARD_ABI
                                                                          : ENGINE_BUNDLES::SCHEMATIC_ABI ),
                                   wxS( "--cache" ), cache.GetPath() };

    // A bundle named by JX_ENGINE_BUNDLE is a local build of the engines, not a fetched one: no signature.
    wxString forced;

    if( wxGetEnv( wxS( "JX_ENGINE_BUNDLE" ), &forced ) && forced == aBundle.dir )
        args.push_back( wxS( "--bundled" ) );

    for( const wxString& r : aRead )
    {
        args.push_back( wxS( "--allow-read" ) );
        args.push_back( r );
    }

    for( const wxString& w : aWrite )
    {
        args.push_back( wxS( "--allow-write" ) );
        args.push_back( w );
    }

    std::vector<const wchar_t*> argv;

    for( const wxString& a : args )
        argv.push_back( a.wc_str() );

    argv.push_back( nullptr );

    m_process = new wxProcess();
    m_process->Redirect();
    m_pid = wxExecute( argv.data(), wxEXEC_ASYNC | wxEXEC_HIDE_CONSOLE, m_process );

    if( m_pid <= 0 )
    {
        delete m_process;
        m_process = nullptr;
        m_pid = 0;

        if( aError )
            *aError = _( "The engine host would not start." );

        return false;
    }

    // The first answer tells whether the engine came up: the host verifies the bundle, starts the module and checks
    // its interface on the first request.
    std::optional<nlohmann::json> hello = Request( { { "fn", "host" } }, aError, nullptr, 600000 );

    if( !hello || !hello->is_object() || !hello->value( "ok", false ) )
    {
        Stop();
        return false;
    }

    return true;
}


void ENGINE_HOST::Stop()
{
    if( m_process )
    {
        if( m_pid && wxProcess::Exists( m_pid ) )
        {
            // closing its input lets the host end by itself; kill it when it does not
            if( m_process->GetOutputStream() )
                m_process->CloseOutput();

            for( int i = 0; i < 50 && wxProcess::Exists( m_pid ); ++i )
                wxMilliSleep( 10 );

            if( wxProcess::Exists( m_pid ) )
                wxProcess::Kill( m_pid, wxSIGKILL, wxKILL_CHILDREN );
        }

        m_process->Detach();
        m_process = nullptr;
    }

    m_pid = 0;
    m_pending.clear();
}


bool ENGINE_HOST::readLine( std::string& aLine, wxString* aError, PROGRESS_REPORTER* aReporter, int aTimeoutMs )
{
    wxInputStream* out = m_process ? m_process->GetInputStream() : nullptr;
    wxInputStream* err = m_process ? m_process->GetErrorStream() : nullptr;
    wxLongLong     start = wxGetLocalTimeMillis();
    char           buf[16384];

    while( true )
    {
        size_t nl = m_pending.find( '\n' );

        if( nl != std::string::npos )
        {
            aLine = m_pending.substr( 0, nl );
            m_pending.erase( 0, nl + 1 );

            if( !aLine.empty() && aLine.back() == '\r' )
                aLine.pop_back();

            return true;
        }

        bool any = false;

        while( out && out->CanRead() )
        {
            out->Read( buf, sizeof( buf ) );
            size_t n = out->LastRead();

            if( n == 0 )
                break;

            m_pending.append( buf, n );
            any = true;

            if( m_pending.find( '\n' ) != std::string::npos )
                break;
        }

        // the host writes to stderr only with --verbose or when it fails; keep the pipe from filling
        while( err && err->CanRead() )
        {
            err->Read( buf, sizeof( buf ) );
            size_t n = err->LastRead();

            if( n == 0 )
                break;

            wxLogTrace( traceEngine, wxS( "host: %s" ), wxString::FromUTF8( buf, n ) );
        }

        if( any )
            continue;

        if( !m_pid || !wxProcess::Exists( m_pid ) )
        {
            m_engineStopped = true;

            if( aError )
                *aError = _( "The engine host stopped." );

            Stop();
            return false;
        }

        if( aTimeoutMs > 0 && wxGetLocalTimeMillis() - start > aTimeoutMs )
        {
            m_engineStopped = true;

            if( aError )
                *aError = _( "The engine took too long and was stopped." );

            Stop();
            return false;
        }

        if( aReporter && !aReporter->KeepRefreshing() )
        {
            if( aError )
                *aError = _( "Cancelled." );

            Stop();
            return false;
        }

        wxMilliSleep( 2 );
    }
}


std::optional<nlohmann::json> ENGINE_HOST::Request( const nlohmann::json& aCmd, wxString* aError,
                                                    PROGRESS_REPORTER* aReporter, int aTimeoutMs )
{
    if( !m_process || !m_pid )
    {
        if( aError )
            *aError = _( "The engine host is not running." );

        return std::nullopt;
    }

    std::string line = aCmd.dump( -1, ' ', false, nlohmann::json::error_handler_t::replace ) + "\n";

    wxOutputStream* in = m_process->GetOutputStream();

    if( !in )
    {
        if( aError )
            *aError = _( "The engine host is not running." );

        return std::nullopt;
    }

    size_t written = 0;

    while( written < line.size() )
    {
        in->Write( line.data() + written, line.size() - written );
        size_t n = in->LastWrite();

        // The pipe to the host does not block (wxPipeOutputStream): a full pipe takes nothing until the host has
        // read more.  Only a host that is gone ends the request.
        if( n == 0 && m_pid && wxProcess::Exists( m_pid ) )
        {
            wxMilliSleep( 1 );
            continue;
        }

        if( n == 0 )
        {
            m_engineStopped = true;

            if( aError )
                *aError = _( "The engine host stopped." );

            Stop();
            return std::nullopt;
        }

        written += n;
    }

    in->Sync();

    std::string answer;

    if( !readLine( answer, aError, aReporter, aTimeoutMs ) )
        return std::nullopt;

    try
    {
        nlohmann::json j = nlohmann::json::parse( answer );

        if( j.is_object() && j.contains( "error" ) )
        {
            if( j.value( "stopped", false ) )
                m_engineStopped = true;

            if( aError )
                *aError = wxString::FromUTF8( j["error"].is_string() ? j["error"].get<std::string>() : j["error"].dump() );

            return std::nullopt;
        }

        return j;
    }
    catch( ... )
    {
        if( aError )
            *aError = _( "The engine host answered something that is not JSON." );

        return std::nullopt;
    }
}


// ------------------------------------------------------------------------------------------- ENGINE_UPDATER

static int getUrl( const std::string& aUrl, std::ostream* aOut, PROGRESS_REPORTER* aReporter, size_t aLimit,
                   std::string* aError )
{
    bool tooBig = false;

    TRANSFER_CALLBACK callback = [&]( size_t dltotal, size_t dlnow, size_t, size_t )
    {
        if( aLimit > 0 && ( dltotal > aLimit || dlnow > aLimit ) )
        {
            tooBig = true;
            return true;
        }

        if( aReporter && dltotal > 0 )
            aReporter->SetCurrentProgress( dlnow / (double) dltotal );

        return aReporter ? !aReporter->KeepRefreshing() : false;
    };

    KICAD_CURL_EASY curl;
    curl.SetHeader( "Accept", "application/json" );
    curl.SetOutputStream( aOut );
    curl.SetURL( aUrl );
    curl.SetFollowRedirects( true );
    curl.SetTransferCallback( callback, 250000L );
    curl.SetConnectTimeout( 20L );
    curl.SetStallTimeout( 1000L, 60L );
    // the server keeps every file gzip-compressed; curl unpacks it
    curl_easy_setopt( curl.GetCurl(), CURLOPT_ACCEPT_ENCODING, "gzip" );

    int code = curl.Perform();

    if( code != CURLE_OK )
    {
        if( aError )
            *aError = tooBig ? "too large" : curl.GetErrorText( code );

        return 0;
    }

    return curl.GetResponseStatusCode();
}


wxString ENGINE_UPDATER::CheckNow( PROGRESS_REPORTER* aReporter )
{
    if( ENGINE_BUNDLES::HostExecutable().IsEmpty() )
        return wxS( "no engine host in this build" );

    if( !ENGINE_BUNDLES::UseNewerEngines() )
        return wxS( "newer engines are turned off" );

    // offer=2 tells the server this desktop reads an offer safely.  2.4.0 and 2.4.1 crashed on any offer (see the
    // files loop below) and do not send it, so the server never offers them an engine.
    std::string query = "?abi=" + std::to_string( ENGINE_BUNDLES::BOARD_ABI )
                        + "&sch_abi=" + std::to_string( ENGINE_BUNDLES::SCHEMATIC_ABI ) + "&offer=2";
    std::string url = std::string( ENGINE_QUERY_ENDPOINT ) + query;
    wxString base;

    if( wxGetEnv( wxS( "JX_ENGINE_SERVER" ), &base ) && !base.IsEmpty() )
        url = std::string( base.ToUTF8() ) + "/api/desktop/engine" + query;

    std::stringstream body;
    std::string       err;
    int               status = getUrl( url, &body, nullptr, 1 << 20, &err );

    if( status != 200 )
        return wxString::Format( wxS( "no engine offered (%d %s)" ), status, err );

    nlohmann::json offer;

    try
    {
        offer = nlohmann::json::parse( body.str() );
    }
    catch( ... )
    {
        return wxS( "the engine offer is not JSON" );
    }

    std::string manifestText = offer.value( "manifest", std::string() );
    std::string signature = offer.value( "signature", std::string() );
    nlohmann::json manifest;

    try
    {
        manifest = nlohmann::json::parse( manifestText );
    }
    catch( ... )
    {
        return wxS( "the offered manifest is not JSON" );
    }

    wxString version = wxString::FromUTF8( manifest.value( "version", std::string() ) );
    wxString built = wxString::FromUTF8( manifest.value( "built", std::string() ) );

    if( manifest.value( "abi", 0 ) != ENGINE_BUNDLES::BOARD_ABI
        || manifest.value( "sch_abi", 0 ) != ENGINE_BUNDLES::SCHEMATIC_ABI )
        return wxS( "the offered engine speaks other interfaces" );

    if( built.IsEmpty() || built <= ENGINE_BUNDLES::BuiltInEngineDate() )
        return wxS( "the offered engine is not newer than the built-in one" );

    if( std::optional<ENGINE_BUNDLES::BUNDLE> have = ENGINE_BUNDLES::Installed() )
    {
        if( have->version == version )
            return wxS( "already have " ) + version;
    }

    for( const auto& bad : ENGINE_BUNDLES::ReadState().value( "set_aside", nlohmann::json::array() ) )
    {
        if( bad.is_object() && wxString::FromUTF8( bad.value( "version", std::string() ) ) == version )
            return wxS( "engine " ) + version + wxS( " was set aside before" );
    }

    // ---- fetch into a staging folder
    wxFileName staging( ENGINE_BUNDLES::StateDir(), wxEmptyString );
    staging.AppendDir( wxS( ".staging" ) );

    if( staging.DirExists() )
        wxFileName::Rmdir( staging.GetPath(), wxPATH_RMDIR_RECURSIVE );

    if( !wxFileName::Mkdir( staging.GetPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
        return wxS( "could not make " ) + staging.GetPath();

    auto writeText = [&]( const wxString& aName, const std::string& aText )
    {
        std::ofstream f( wxFileName( staging.GetPath(), aName ).GetFullPath().fn_str(),
                         std::ios::binary | std::ios::trunc );
        f << aText;
        return f.good();
    };

    if( !writeText( wxS( "manifest.json" ), manifestText ) || !writeText( wxS( "manifest.sig" ), signature + "\n" ) )
        return wxS( "could not write the manifest" );

    // Keep both in locals: items() on the temporary value() returns would point into freed memory
    // inside the loop (it crashed 2.4.1 at start-up as soon as the server offered an engine).
    const nlohmann::json offeredFiles = offer.value( "files", nlohmann::json::object() );
    const nlohmann::json listedFiles = manifest.value( "files", nlohmann::json::object() );

    for( const auto& [name, entry] : offeredFiles.items() )
    {
        // only plain file names the manifest itself lists
        if( name.find_first_of( "/\\:" ) != std::string::npos || name.empty() || name[0] == '.'
            || !listedFiles.is_object() || !listedFiles.contains( name ) || !entry.is_object() )
            return wxS( "the offer names an unexpected file" );

        std::string fileUrl = entry.value( "url", std::string() );

        if( fileUrl.rfind( "https://", 0 ) != 0 && base.IsEmpty() )
            return wxS( "the offer names a file that is not on https" );

        std::ofstream f( wxFileName( staging.GetPath(), wxString::FromUTF8( name ) ).GetFullPath().fn_str(),
                         std::ios::binary | std::ios::trunc );
        int code = getUrl( fileUrl, &f, aReporter, 256 << 20, &err );
        f.close();

        if( code != 200 )
        {
            wxFileName::Rmdir( staging.GetPath(), wxPATH_RMDIR_RECURSIVE );
            return wxString::Format( wxS( "download of %s failed (%d %s)" ), name, code, err );
        }
    }

    // ---- check it: signature, hashes, interfaces, a DRC that must find its violation, modules compiled
    wxFileName cache( ENGINE_BUNDLES::StateDir(), wxEmptyString );
    cache.AppendDir( wxS( "compiled" ) );

    wxString selftestLog = wxFileName( ENGINE_BUNDLES::StateDir(), wxS( "selftest.log" ) ).GetFullPath();
    long     rc = runAndWait( { ENGINE_BUNDLES::HostExecutable(), wxS( "selftest" ), staging.GetPath(), wxS( "--abi" ),
                                wxString::Format( wxS( "%d" ), ENGINE_BUNDLES::BOARD_ABI ), wxS( "--sch-abi" ),
                                wxString::Format( wxS( "%d" ), ENGINE_BUNDLES::SCHEMATIC_ABI ), wxS( "--cache" ),
                                cache.GetPath() },
                              selftestLog );

    if( rc != 0 )
    {
        wxString why = wxS( "self-test failed" );
        wxFFile  logFile( selftestLog, wxS( "rb" ) );
        wxString text;

        if( logFile.IsOpened() && logFile.ReadAll( &text ) )
        {
            text.Trim();

            if( !text.IsEmpty() )
                why = text.AfterLast( '\n' ).Trim();
        }

        wxFileName::Rmdir( staging.GetPath(), wxPATH_RMDIR_RECURSIVE );
        ENGINE_BUNDLES::SetAside( version, why );
        return wxS( "engine " ) + version + wxS( " failed its self-test: " ) + why;
    }

    ENGINE_BUNDLES::BUNDLE b;
    b.version = version;
    b.built = built;
    wxString installError;

    if( !ENGINE_BUNDLES::Install( staging.GetPath(), b, &installError ) )
        return installError;

    return wxS( "installed engine " ) + version;
}


void ENGINE_UPDATER::CheckInBackground()
{
    static std::atomic<bool> started( false );

    if( started.exchange( true ) )
        return;

    thread_pool& tp = GetKiCadThreadPool();

    tp.detach_task(
            []()
            {
                wxString what;

                // an offer the server got wrong must never take the app down with it
                try
                {
                    what = ENGINE_UPDATER::CheckNow( nullptr );
                }
                catch( const std::exception& e )
                {
                    what = wxS( "check failed: " ) + wxString::FromUTF8( e.what() );
                }

                wxLogTrace( traceEngine, wxS( "engine update check: %s" ), what );
            } );
}
