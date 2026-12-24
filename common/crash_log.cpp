/*
 * This program source code file is part of Junction, a KiCad fork.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 */

#include <crash_log.h>

#include <build_version.h>
#include <collab/collab_product.h>
#include <confirm.h>
#include <ki_exception.h>
#include <kicad_curl/kicad_curl.h>
#include <kicad_curl/kicad_curl_easy.h>
#include <paths.h>
#include <thread_pool.h>

#include <json_common.h>

#include <wx/app.h>
#include <wx/dir.h>
#include <wx/ffile.h>
#include <wx/intl.h>
#include <wx/filename.h>
#include <wx/log.h>
#include <wx/utils.h>
#include <wx/timer.h>
#include <wx/toplevel.h>
#include <wx/eventfilter.h>

#include <algorithm>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <typeinfo>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#include <io.h>
#include <fcntl.h>
#include <sys/stat.h>
#else
#include <csignal>
#include <execinfo.h>
#include <fcntl.h>
#include <unistd.h>
#endif

#if defined( __GNUC__ ) || defined( __clang__ )
#include <cxxabi.h>
#endif

namespace CRASH_LOG
{

static const wxChar* const traceCrash = wxT( "KICAD_CRASH_LOG" );

// Everything a fatal handler needs is prepared ahead in fixed buffers: a signal handler may not allocate.
static char              g_fatalPath[2048];
static char              g_header[4096];
static std::atomic<bool> g_installed( false );
static std::atomic<bool> g_fatalWritten( false );
static time_t            g_started = 0;

static const int         CRUMBS = 40;
static const int         CRUMB_LEN = 240;
static char              g_crumbs[CRUMBS][CRUMB_LEN];
static std::atomic<int>  g_crumbNext( 0 );

// Reports written this run for errors the program survived, by message: written once, then counted.
static std::mutex                g_lock;
static std::map<wxString, int>   g_seen;
static std::set<wxString>        g_told;
static int                       g_writtenThisRun = 0;
static const int                 MAX_REPORTS_PER_RUN = 10;
static const size_t              MAX_REPORT_BYTES = 256 * 1024;
static const int                 KEEP_REPORTS = 50;


static size_t cat( char* aBuf, size_t aCap, size_t aLen, const char* aText )
{
    while( aText && *aText && aLen + 1 < aCap )
        aBuf[aLen++] = *aText++;

    aBuf[aLen] = 0;
    return aLen;
}


wxString ReportDir()
{
    wxFileName dir( PATHS::GetUserCachePath(), wxEmptyString );
    dir.AppendDir( wxS( "crash-reports" ) );
    return dir.GetPath();
}


static wxString settingsFile()
{
    return wxFileName( ReportDir(), wxS( "settings.json" ) ).GetFullPath();
}


bool SendReports()
{
    // no settings yet is the usual case: wxFFile would log "can't open file", which shows as an error box
    if( !wxFileName::FileExists( settingsFile() ) )
        return true;

    wxLogNull quiet;
    wxFFile   f( settingsFile(), wxS( "rb" ) );
    wxString text;

    if( !f.IsOpened() || !f.ReadAll( &text ) )
        return true;

    nlohmann::json j = nlohmann::json::parse( std::string( text.ToUTF8() ), nullptr, false );
    return !j.is_object() || j.value( "send", true );
}


void SetSendReports( bool aSend )
{
    wxFileName::Mkdir( ReportDir(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );
    nlohmann::json j = { { "send", aSend } };
    wxFFile f( settingsFile(), wxS( "wb" ) );

    if( f.IsOpened() )
        f.Write( wxString::FromUTF8( j.dump( 2 ) ) );
}


void Breadcrumb( const wxString& aCategory, const wxString& aMessage )
{
    if( !g_installed )
        return;

    int slot = g_crumbNext.fetch_add( 1 ) % CRUMBS;

    if( slot < 0 )
        slot += CRUMBS;

    wxString line = wxDateTime::UNow().Format( wxS( "%H:%M:%S " ) ) + aCategory + wxS( ": " ) + aMessage;
    line.Replace( wxS( "\n" ), wxS( " " ) );
    std::string utf8( line.ToUTF8() );
    char*       out = g_crumbs[slot];

    // A crash handler may read the slot while it is being written: the first byte goes in last, so a half-written
    // line reads as empty, and the terminator is always inside the slot.
    size_t n = std::min( utf8.size(), (size_t) CRUMB_LEN - 1 );

    if( n == 0 )
        return;

    out[0] = 0;
    memcpy( out + 1, utf8.data() + 1, n - 1 );
    out[n] = 0;
    out[0] = utf8[0];
}


/// The recent actions, oldest first, into aBuf (signal-safe).
static size_t appendCrumbs( char* aBuf, size_t aCap, size_t aLen )
{
    int next = g_crumbNext.load();
    int first = std::max( 0, next - CRUMBS );

    aLen = cat( aBuf, aCap, aLen, "--- recent actions\n" );

    for( int i = first; i < next; i++ )
    {
        const char* c = g_crumbs[i % CRUMBS];

        if( !c[0] )
            continue;

        aLen = cat( aBuf, aCap, aLen, c );
        aLen = cat( aBuf, aCap, aLen, "\n" );
    }

    return aLen;
}


static void buildHeader( const wxString& aProgram )
{
    wxString h;
    h << wxS( "Junction crash report 1\n" );
    h << wxS( "version: " ) << KICAD_COLLAB_PRODUCT_VERSION << wxS( "\n" );
    h << wxS( "build: " ) << GetBuildVersion() << wxS( "\n" );
    h << wxS( "os: " ) << wxGetOsDescription() << wxS( " " ) << GetPlatformGetBitnessName() << wxS( "\n" );
    h << wxS( "program: " ) << aProgram << wxS( "\n" );
    h << wxS( "started: " ) << wxDateTime::Now().FormatISOCombined() << wxS( "\n" );

    std::string utf8( h.ToUTF8() );
    g_header[0] = 0;
    cat( g_header, sizeof( g_header ), 0, utf8.c_str() );
}


static wxString demangle( const char* aName )
{
#if defined( __GNUC__ ) || defined( __clang__ )
    int   status = 0;
    char* out = abi::__cxa_demangle( aName, nullptr, nullptr, &status );

    if( status == 0 && out )
    {
        wxString s = wxString::FromUTF8( out );
        free( out );
        return s;
    }
#endif
    return wxString::FromUTF8( aName );
}


wxString Describe( std::exception_ptr aPtr )
{
    if( !aPtr )
        return wxS( "no exception" );

    try
    {
        std::rethrow_exception( aPtr );
    }
    catch( const IO_ERROR& e )
    {
        return demangle( typeid( e ).name() ) + wxS( ": " ) + e.What();
    }
    catch( const std::exception& e )
    {
        return demangle( typeid( e ).name() ) + wxS( ": " ) + wxString::FromUTF8( e.what() );
    }
    catch( ... )
    {
        return wxS( "an exception of unknown type" );
    }
}


/// The stack of the calling thread as text lines (not signal-safe).
static wxString stackText( int aSkip )
{
    wxString out;
#ifdef _WIN32
    void*  frames[64];
    USHORT n = RtlCaptureStackBackTrace( aSkip, 64, frames, nullptr );
    std::vector<HMODULE> modules;

    for( USHORT i = 0; i < n; i++ )
    {
        HMODULE mod = nullptr;
        wchar_t name[MAX_PATH] = L"?";

        if( GetModuleHandleExW( GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                (LPCWSTR) frames[i], &mod ) )
        {
            GetModuleFileNameW( mod, name, MAX_PATH );
        }

        out << wxString::Format( wxS( "%2d %s +0x%llx\n" ), (int) i, wxFileName( name ).GetFullName(),
                                 (unsigned long long) ( (char*) frames[i] - (char*) mod ) );

        if( mod && std::find( modules.begin(), modules.end(), mod ) == modules.end() )
            modules.push_back( mod );
    }

    // The link stamp and size of each module tell which build the offsets belong to: a
    // report's version alone does not (test builds, self-built copies share it).
    out << wxS( "--- modules\n" );

    for( HMODULE mod : modules )
    {
        wchar_t name[MAX_PATH] = L"?";
        GetModuleFileNameW( mod, name, MAX_PATH );
        const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>( mod );
        const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS*>( reinterpret_cast<const char*>( mod )
                                                                    + dos->e_lfanew );
        out << wxString::Format( wxS( "%s stamp 0x%08lx size 0x%lx\n" ), wxFileName( name ).GetFullName(),
                                 (unsigned long) nt->FileHeader.TimeDateStamp,
                                 (unsigned long) nt->OptionalHeader.SizeOfImage );
    }
#else
    void* frames[64];
    int   n = backtrace( frames, 64 );
    char** syms = backtrace_symbols( frames, n );

    for( int i = aSkip; i < n; i++ )
        out << ( syms ? wxString::FromUTF8( syms[i] ) : wxString::Format( wxS( "%p" ), frames[i] ) ) << wxS( "\n" );

    free( syms );
#endif
    return out;
}


static wxString writeReport( const wxString& aKind, const wxString& aMessage, bool aFatal, const wxString& aWhere,
                             const wxString& aStack, const wxString& aPath = wxEmptyString )
{
    wxFileName::Mkdir( ReportDir(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

    wxString path = aPath;

    if( path.IsEmpty() )
    {
        path = wxFileName( ReportDir(), wxString::Format( wxS( "error-%s-%lu-%d.txt" ),
                                                          wxDateTime::Now().Format( wxS( "%Y%m%d-%H%M%S" ) ),
                                                          wxGetProcessId(), g_writtenThisRun ) ).GetFullPath();
    }

    std::vector<char> crumbs( CRUMBS * CRUMB_LEN + 64 );
    appendCrumbs( crumbs.data(), crumbs.size(), 0 );

    wxString text = wxString::FromUTF8( g_header );
    text << wxS( "kind: " ) << aKind << wxS( "\n" );
    text << wxS( "fatal: " ) << ( aFatal ? wxS( "yes" ) : wxS( "no" ) ) << wxS( "\n" );
    text << wxS( "when: " ) << wxDateTime::Now().FormatISOCombined() << wxS( "\n" );

    if( !aWhere.IsEmpty() )
        text << wxS( "where: " ) << aWhere << wxS( "\n" );

    wxString msg = aMessage;
    msg.Replace( wxS( "\n" ), wxS( " | " ) );
    text << wxS( "message: " ) << msg << wxS( "\n" );
    text << wxString::FromUTF8( crumbs.data() );

    if( !aStack.IsEmpty() )
        text << wxS( "--- stack\n" ) << aStack;

    wxFFile f( path, wxS( "wb" ) );

    if( !f.IsOpened() || !f.Write( text ) )
        return wxEmptyString;

    wxLogTrace( traceCrash, wxS( "crash report written: %s" ), path );
    return path;
}


wxString RecordException( std::exception_ptr aPtr, const wxString& aWhere )
{
    wxString msg = Describe( aPtr );
    std::lock_guard<std::mutex> lock( g_lock );

    if( g_seen[msg]++ > 0 || g_writtenThisRun >= MAX_REPORTS_PER_RUN )
        return wxEmptyString;

    // The stack here is the event loop's (the throw has unwound); the recent actions say what was running.
    wxString path = writeReport( wxS( "exception" ), msg, false, aWhere, wxEmptyString );

    if( !path.IsEmpty() )
        g_writtenThisRun++;

    return path;
}


bool HandleMainLoopException()
{
    std::exception_ptr ptr = std::current_exception();
    wxString           msg = Describe( ptr );

    RecordException( ptr, wxS( "event handler" ) );
    wxLogTrace( traceCrash, wxS( "exception in the main loop: %s" ), msg );

    bool tell = false;

    {
        std::lock_guard<std::mutex> lock( g_lock );
        tell = g_told.insert( msg ).second;
    }

    // Tell the person once per kind of error, after the handler has unwound (not in the unattended smoke test,
    // which fails on the report instead).
    if( tell && wxTheApp && !wxGetEnv( wxS( "JX_SMOKE_TEST" ), nullptr ) )
    {
        wxString text = wxString::Format( _( "Junction ran into an internal error and kept running:\n\n%s\n\n"
                                             "Save your work. A crash report was saved%s." ),
                                          msg, SendReports() ? _( " and will be sent to junctioneda.com so it "
                                                                  "can be fixed" )
                                                             : wxString() );
        wxTheApp->CallAfter( [text]() { DisplayErrorMessage( nullptr, text ); } );
    }

    return true;
}


#ifndef _WIN32

static const int FATAL_SIGNALS[] = { SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT };


static const char* signalName( int aSig )
{
    switch( aSig )
    {
    case SIGSEGV: return "SIGSEGV (invalid memory access)";
    case SIGBUS:  return "SIGBUS (bus error)";
    case SIGILL:  return "SIGILL (illegal instruction)";
    case SIGFPE:  return "SIGFPE (arithmetic error)";
    case SIGABRT: return "SIGABRT (abort)";
    default:      return "fatal signal";
    }
}


/// The fatal-signal handler: write the report with only async-signal-safe calls, then die the usual way so the
/// operating system's own crash reporter still runs.  A one-argument handler, because other code (ngspice,
/// navlib) saves it and calls sa_handler.
static void onFatalSignal( int aSig )
{
    signal( aSig, SIG_DFL );

    if( !g_fatalWritten.exchange( true ) )
    {
        int fd = open( g_fatalPath, O_WRONLY | O_CREAT | O_TRUNC, 0600 );

        if( fd >= 0 )
        {
            static char buf[CRUMBS * CRUMB_LEN + 8192];
            size_t      len = cat( buf, sizeof( buf ), 0, g_header );
            len = cat( buf, sizeof( buf ), len, "kind: signal\nfatal: yes\nmessage: " );
            len = cat( buf, sizeof( buf ), len, signalName( aSig ) );
            len = cat( buf, sizeof( buf ), len, "\n" );
            len = appendCrumbs( buf, sizeof( buf ), len );
            len = cat( buf, sizeof( buf ), len, "--- stack\n" );
            ssize_t ignored = write( fd, buf, len );
            (void) ignored;

            void* frames[64];
            int   n = backtrace( frames, 64 );
            backtrace_symbols_fd( frames, n, fd );
            close( fd );
        }
    }

    raise( aSig );
}

#else

static LPTOP_LEVEL_EXCEPTION_FILTER g_previousFilter = nullptr;


static LONG WINAPI onUnhandledSeh( EXCEPTION_POINTERS* aInfo )
{
    if( !g_fatalWritten.exchange( true ) )
    {
        DWORD    code = aInfo && aInfo->ExceptionRecord ? aInfo->ExceptionRecord->ExceptionCode : 0;
        void*    addr = aInfo && aInfo->ExceptionRecord ? aInfo->ExceptionRecord->ExceptionAddress : nullptr;
        HMODULE  mod = nullptr;
        wchar_t  name[MAX_PATH] = L"?";

        if( addr && GetModuleHandleExW( GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                                                | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                        (LPCWSTR) addr, &mod ) )
        {
            GetModuleFileNameW( mod, name, MAX_PATH );
        }

        const char* what = code == EXCEPTION_ACCESS_VIOLATION       ? "access violation"
                           : code == EXCEPTION_STACK_OVERFLOW       ? "stack overflow"
                           : code == EXCEPTION_ILLEGAL_INSTRUCTION  ? "illegal instruction"
                           : code == EXCEPTION_INT_DIVIDE_BY_ZERO   ? "integer divide by zero"
                           : code == 0xE06D7363                     ? "C++ exception"
                                                                    : "structured exception";
        char msg[1024];
        snprintf( msg, sizeof( msg ), "0x%08lX %s at %ls +0x%llx", (unsigned long) code, what,
                  wxFileName( name ).GetFullName().wc_str(),
                  (unsigned long long) ( (char*) addr - (char*) mod ) );

        writeReport( wxS( "windows-exception" ), wxString::FromUTF8( msg ), true, wxEmptyString, stackText( 0 ),
                     wxString::FromUTF8( g_fatalPath ) );
    }

    return g_previousFilter ? g_previousFilter( aInfo ) : EXCEPTION_CONTINUE_SEARCH;
}

#endif


[[noreturn]] static void onTerminate()
{
    if( !g_fatalWritten.exchange( true ) )
    {
        std::exception_ptr ptr = std::current_exception();
        wxString           msg = ptr ? Describe( ptr ) : wxString( wxS( "std::terminate without an exception" ) );

        // Nothing caught it, so nothing unwound: the throw is still on this stack.
        writeReport( wxS( "terminate" ), msg, true, wxEmptyString, stackText( 1 ),
                     wxString::FromUTF8( g_fatalPath ) );
    }

    std::abort();
}


bool Unattended()
{
    static const bool unattended = wxGetEnv( wxS( "JX_SMOKE_TEST" ), nullptr );
    return unattended;
}


/// In the smoke test, wxLogError and friends write to the test's log instead of opening a message box nobody will
/// close (on GTK that box's own loop swallowed Board Setup's exit and the test hung).
class SMOKE_LOG_TARGET : public wxLog
{
protected:
    void DoLogTextAtLevel( wxLogLevel aLevel, const wxString& aMsg ) override
    {
        if( aLevel > wxLOG_Info )
            return;

        wxString path;

        if( !wxGetEnv( wxS( "JX_SMOKE_TEST" ), &path ) || path.IsEmpty() )
            return;

        wxFFile f( path, wxS( "a" ) );

        if( f.IsOpened() )
            f.Write( wxString::Format( wxS( "log %s: %s\n" ), aLevel <= wxLOG_Error ? wxS( "error" ) : wxS( "note" ),
                                       aMsg ) );
    }
};


/// Counts the events the app handles, by event class and target class: after a hang the smoke watch turns it on for
/// one tick, and the busiest entries show what keeps the event loop from returning (a CallAfter's class names the
/// lambda that queued it).
class EVENT_TALLY : public wxEventFilter
{
public:
    int FilterEvent( wxEvent& aEvent ) override
    {
        wxString key = demangle( typeid( aEvent ).name() );
        key << wxString::Format( wxS( " type %d" ), (int) aEvent.GetEventType() );

        if( wxObject* obj = aEvent.GetEventObject() )
            key << wxS( " on " ) << demangle( typeid( *obj ).name() );

        m_counts[key]++;
        return Event_Skip;
    }

    wxString Top( int aMax ) const
    {
        std::vector<std::pair<int, wxString>> v;

        for( const auto& [key, n] : m_counts )
            v.emplace_back( n, key );

        std::sort( v.rbegin(), v.rend() );
        wxString out;

        for( int i = 0; i < (int) v.size() && i < aMax; i++ )
            out << wxString::Format( wxS( "events: %d x %s\n" ), v[i].first, v[i].second.Left( 300 ) );

        return out;
    }

private:
    std::map<wxString, int> m_counts;
};


/// The unattended smoke test (JX_SMOKE_TEST, pcbnew/smoke_test.cpp): every 20 s, the last actions and the open
/// windows go in its log, so a run that hangs on a question shows which.
class SMOKE_WATCH : public wxTimer
{
public:
    void Notify() override
    {
        wxString path;

        if( !wxGetEnv( wxS( "JX_SMOKE_TEST" ), &path ) || path.IsEmpty() )
            return;

        wxString line = wxS( "watch:" );
        int      next = g_crumbNext.load();

        for( int i = std::max( 0, next - 4 ); i < next; i++ )
            line << wxS( " [" ) << wxString::FromUTF8( g_crumbs[i % CRUMBS] ) << wxS( "]" );

        line << wxS( " windows:" );

        for( wxWindow* w : wxTopLevelWindows )
        {
            if( w && w->IsShown() )
                line << wxS( " \"" ) << w->GetLabel() << wxS( "\"" );
        }

        wxFFile f( path, wxS( "a" ) );

        if( f.IsOpened() )
            f.Write( line + wxS( "\n" ) );

        // No new action for two minutes: the main thread is stuck in a nested event loop (this timer runs inside it),
        // so the stack here shows who entered that loop.  Written once, as a report the launch tests symbolise.
        m_still = ( next == m_lastNext ) ? m_still + 1 : 0;
        m_lastNext = next;

        if( m_tally )
        {
            wxEvtHandler::RemoveFilter( m_tally.get() );
            line = m_tally->Top( 15 ) + wxString::Format( wxS( "pending events: %d\n" ),
                                                         (int) ( wxTheApp && wxTheApp->HasPendingEvents() ) );
            m_tally.reset();

            if( f.IsOpened() )
                f.Write( line );
        }

        if( m_still >= 6 && !m_dumped )
        {
            m_dumped = true;
            m_tally = std::make_unique<EVENT_TALLY>();
            wxEvtHandler::AddFilter( m_tally.get() );
            writeReport( wxS( "hang" ), wxS( "smoke test: no progress for two minutes" ), false, wxS( "smoke watch" ),
                         stackText( 0 ),
                         wxFileName( ReportDir(), wxString::Format( wxS( "hang-%s-%lu.txt" ),
                                                                    wxDateTime::Now().Format( wxS( "%Y%m%d-%H%M%S" ) ),
                                                                    wxGetProcessId() ) ).GetFullPath() );
        }
    }

private:
    std::unique_ptr<EVENT_TALLY> m_tally;
    int  m_lastNext = -1;
    int  m_still = 0;
    bool m_dumped = false;
};


void Install( const wxString& aProgram )
{
    if( g_installed.exchange( true ) )
        return;

    g_started = time( nullptr );
    wxFileName::Mkdir( ReportDir(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );
    buildHeader( aProgram );

    wxString fatal = wxFileName( ReportDir(), wxString::Format( wxS( "crash-%s-%lu.txt" ),
                                                                wxDateTime::Now().Format( wxS( "%Y%m%d-%H%M%S" ) ),
                                                                wxGetProcessId() ) ).GetFullPath();
    g_fatalPath[0] = 0;
    cat( g_fatalPath, sizeof( g_fatalPath ), 0, fatal.ToUTF8().data() );

    std::set_terminate( onTerminate );

    if( wxGetEnv( wxS( "JX_SMOKE_TEST" ), nullptr ) && wxTheApp )
    {
        static SMOKE_WATCH watch;
        watch.Start( 20000 );
        delete wxLog::SetActiveTarget( new SMOKE_LOG_TARGET() );
    }

#ifdef _WIN32
    g_previousFilter = SetUnhandledExceptionFilter( onUnhandledSeh );
#else
    // A stack overflow needs its own stack to report on (the main thread's).
    static std::vector<char> altStack( std::max<size_t>( 64 * 1024, SIGSTKSZ ) );
    stack_t                  ss = {};
    ss.ss_sp = altStack.data();
    ss.ss_size = altStack.size();
    sigaltstack( &ss, nullptr );

    for( int sig : FATAL_SIGNALS )
    {
        struct sigaction sa = {};
        sa.sa_handler = onFatalSignal;
        sigemptyset( &sa.sa_mask );
        sa.sa_flags = SA_ONSTACK;
        sigaction( sig, &sa, nullptr );
    }
#endif
}


/// The reports earlier runs left, oldest first; prunes the old ones.
static std::vector<wxString> pending()
{
    std::vector<std::pair<time_t, wxString>> found;
    wxDir                                    dir( ReportDir() );
    wxString                                 name;

    if( !dir.IsOpened() )
        return {};

    for( bool ok = dir.GetFirst( &name, wxS( "*.txt" ), wxDIR_FILES ); ok; ok = dir.GetNext( &name ) )
    {
        wxFileName fn( ReportDir(), name );
        time_t     mtime = fn.GetModificationTime().GetTicks();

        // older than 30 days: nobody will look any more
        if( mtime < time( nullptr ) - 30 * 24 * 3600 )
        {
            wxRemoveFile( fn.GetFullPath() );
            continue;
        }

        // this run's own reports go next time, with the run's whole story
        if( mtime >= g_started && fn.GetFullName().Contains( wxString::Format( wxS( "-%lu" ), wxGetProcessId() ) ) )
            continue;

        found.emplace_back( mtime, fn.GetFullPath() );
    }

    std::sort( found.begin(), found.end() );

    while( found.size() > (size_t) KEEP_REPORTS )
    {
        wxRemoveFile( found.front().second );
        found.erase( found.begin() );
    }

    std::vector<wxString> out;

    for( const auto& [t, p] : found )
        out.push_back( p );

    return out;
}


int SendPendingNow()
{
    if( !SendReports() )
        return 0;

    wxString server = KICAD_COLLAB_PRODUCT_SITE;
    wxGetEnv( wxS( "JX_CRASH_SERVER" ), &server );
    std::string url = std::string( server.ToUTF8() ) + "/api/desktop/crash-reports";
    int         sent = 0;

    for( const wxString& path : pending() )
    {
        wxFFile  f( path, wxS( "rb" ) );
        wxString text;

        if( !f.IsOpened() || !f.ReadAll( &text, wxConvUTF8 ) )
            continue;

        f.Close();
        std::string body( text.ToUTF8() );

        if( body.size() > MAX_REPORT_BYTES )
            body.resize( MAX_REPORT_BYTES );

        KICAD_CURL_EASY curl;
        curl.SetURL( url );
        curl.SetHeader( "Content-Type", "text/plain; charset=utf-8" );

        curl.SetConnectTimeout( 20L );
        curl.SetPostFields( body );

        int code = curl.Perform();
        int status = curl.GetResponseStatusCode();

        if( code != CURLE_OK )
        {
            wxLogTrace( traceCrash, wxS( "crash report not sent (%s); will retry" ),
                        wxString::FromUTF8( curl.GetErrorText( code ) ) );
            break;   // offline: try again next start
        }

        // sent, or refused for good (a 4xx other than too many requests): either way it is done with
        if( ( status >= 200 && status < 300 ) || ( status >= 400 && status < 500 && status != 429 ) )
        {
            wxRemoveFile( path );
            sent += status < 300 ? 1 : 0;
        }
        else
        {
            break;
        }
    }

    return sent;
}


void SendPendingInBackground()
{
    static std::atomic<bool> started( false );

    // the unattended smoke test fails on its reports and never sends them
    if( started.exchange( true ) || !SendReports() || wxGetEnv( wxS( "JX_SMOKE_TEST" ), nullptr ) )
        return;

    GetKiCadThreadPool().detach_task(
            []()
            {
                int n = SendPendingNow();
                wxLogTrace( traceCrash, wxS( "%d crash reports sent" ), n );
            } );
}

} // namespace CRASH_LOG
