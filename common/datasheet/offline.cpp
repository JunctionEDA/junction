/*
 * This program source code file is part of Junction, a KiCad fork.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#include <kicad_curl/kicad_curl.h>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#else
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#include <datasheet/offline.h>
#include <gestfich.h>
#include <thread_pool.h>
#include "offline_policy.h"

#include <atomic>
#include <deque>
#include <filesystem>
#include <fstream>
#include <map>
#include <memory>
#include <mutex>
#include <random>
#include <set>


namespace
{

namespace fs = std::filesystem;
using namespace DATASHEET::OFFLINE;

constexpr size_t MAX_FILES = 512;
constexpr size_t MAX_PDF = 40 * 1024 * 1024;
constexpr size_t MAX_PROJECT = 256 * 1024 * 1024;


struct JOB
{
    fs::path    project;
    std::string url;
    unsigned    generation;
};


// The schematic and board can both request the same datasheet. One worker, at most one
// attempt per project and URL per session, including when the site is down.
std::mutex                               s_mutex;
std::deque<JOB>                          s_pending;
std::map<fs::path, std::set<std::string>> s_seen;
bool                                     s_running = false;
std::atomic<unsigned>                    s_generation = 0;


std::string directUrl( const wxString& aField )
{
    if( aField.size() > 4096 )
        return {};

    wxString trimmed = aField;
    std::string url = trimmed.Trim().Trim( false ).BeforeFirst( '#' ).utf8_string();
    return DirectLink( url ) ? url : std::string();
}


fs::path projectDir( const wxString& aDir )
{
    fs::path dir = ToFsPath( aDir );

    if( !dir.is_absolute() || dir == dir.root_path() )
        return {};

    return dir.has_filename() ? dir : dir.parent_path();
}


fs::file_type typeOf( const fs::path& aPath )
{
#ifdef _WIN32
    // std::filesystem doesn't recognize every junction as a symlink.
    DWORD attrs = GetFileAttributesW( aPath.c_str() );

    if( attrs != INVALID_FILE_ATTRIBUTES && ( attrs & FILE_ATTRIBUTE_REPARSE_POINT ) )
        return fs::file_type::symlink;
#endif

    std::error_code ec;
    return fs::symlink_status( aPath, ec ).type();
}


// Count copies already on disk too. A bad path, unreadable directory or existing destination
// means no request. Never create a datasheets folder just because a field contains a URL.
size_t allowance( const fs::path& aFile )
{
    fs::path dir = aFile.parent_path();

    if( typeOf( dir.parent_path() ) != fs::file_type::directory )
        return 0;

    fs::file_type type = typeOf( dir );

    if( type == fs::file_type::not_found )
        return MAX_PDF;

    if( type != fs::file_type::directory || typeOf( aFile ) != fs::file_type::not_found )
        return 0;

    size_t left = MAX_PROJECT;
    size_t count = 0;

    for( const fs::directory_entry& entry : fs::directory_iterator( dir ) )
    {
        if( typeOf( entry.path() ) != fs::file_type::regular )
            continue;

        uintmax_t size = entry.file_size();

        if( ++count >= MAX_FILES || size >= left )
            return 0;

        left -= size;
    }

    return std::min( MAX_PDF, left );
}


// Check the address libcurl will actually connect to, including after DNS changes, retries
// and redirects. A separate DNS lookup before curl_easy_perform would leave a rebinding window.
curl_socket_t openPublicSocket( void*, curlsocktype aPurpose, curl_sockaddr* aAddress )
{
    if( aPurpose != CURLSOCKTYPE_IPCXN || aAddress->socktype != SOCK_STREAM )
        return CURL_SOCKET_BAD;

    if( aAddress->family == AF_INET && aAddress->addrlen >= sizeof( sockaddr_in ) )
    {
        const auto* addr = reinterpret_cast<const sockaddr_in*>( &aAddress->addr );

        if( ntohs( addr->sin_port ) != 443 || !PublicV4( reinterpret_cast<const unsigned char*>( &addr->sin_addr ) ) )
            return CURL_SOCKET_BAD;
    }
    else if( aAddress->family == AF_INET6 && aAddress->addrlen >= sizeof( sockaddr_in6 ) )
    {
        const auto* addr = reinterpret_cast<const sockaddr_in6*>( &aAddress->addr );

        if( ntohs( addr->sin6_port ) != 443 || !PublicV6( addr->sin6_addr.s6_addr ) )
            return CURL_SOCKET_BAD;
    }
    else
    {
        return CURL_SOCKET_BAD;
    }

    return socket( aAddress->family, aAddress->socktype, aAddress->protocol );
}


struct TRANSFER
{
    unsigned    generation;
    size_t      limit;
    std::string bytes;
};


int progress( void* aData, curl_off_t, curl_off_t, curl_off_t, curl_off_t )
{
    return static_cast<TRANSFER*>( aData )->generation != s_generation || KICAD_CURL::IsShuttingDown();
}


size_t receive( char* aData, size_t aSize, size_t aCount, void* aUser )
{
    TRANSFER& xfer = *static_cast<TRANSFER*>( aUser );

    if( !aSize || aCount > ( xfer.limit - xfer.bytes.size() ) / aSize )
        return 0;

    try
    {
        xfer.bytes.append( aData, aCount * aSize );

        if( xfer.bytes.size() >= 5 && !xfer.bytes.starts_with( "%PDF-" ) )
            return 0;

        return aCount * aSize;
    }
    catch( ... )
    {
        return 0; // Exceptions must not cross libcurl's C callback.
    }
}


bool download( const JOB& aJob, TRANSFER& aTransfer )
{
    std::shared_lock lock( KICAD_CURL::Mutex() );

    if( aJob.generation != s_generation || KICAD_CURL::IsShuttingDown() || !DATASHEET::DownloadsEnabled() )
        return false;

    // Fresh handle without auth, cookies, a proxy or collaboration headers. Fail closed if
    // the installed curl cannot apply the restrictions.
    std::unique_ptr<CURL, decltype( &curl_easy_cleanup )> curl( curl_easy_init(), curl_easy_cleanup );
    CURL* easy = curl.get();

    if( !easy || curl_easy_setopt( easy, CURLOPT_URL, aJob.url.c_str() )
        || curl_easy_setopt( easy, CURLOPT_PROXY, "" )
        || curl_easy_setopt( easy, CURLOPT_PROTOCOLS_STR, "https" )
        || curl_easy_setopt( easy, CURLOPT_REDIR_PROTOCOLS_STR, "https" )
        || curl_easy_setopt( easy, CURLOPT_DISALLOW_USERNAME_IN_URL, 1L )
        || curl_easy_setopt( easy, CURLOPT_OPENSOCKETFUNCTION, openPublicSocket )
        || curl_easy_setopt( easy, CURLOPT_FOLLOWLOCATION, 1L )
        || curl_easy_setopt( easy, CURLOPT_MAXREDIRS, 5L )
        || curl_easy_setopt( easy, CURLOPT_NOSIGNAL, 1L )
        || curl_easy_setopt( easy, CURLOPT_CONNECTTIMEOUT, 6L )
        || curl_easy_setopt( easy, CURLOPT_TIMEOUT, 30L )
        || curl_easy_setopt( easy, CURLOPT_MAXFILESIZE_LARGE, static_cast<curl_off_t>( aTransfer.limit ) )
        || curl_easy_setopt( easy, CURLOPT_WRITEFUNCTION, receive )
        || curl_easy_setopt( easy, CURLOPT_WRITEDATA, &aTransfer )
        || curl_easy_setopt( easy, CURLOPT_XFERINFOFUNCTION, progress )
        || curl_easy_setopt( easy, CURLOPT_XFERINFODATA, &aTransfer )
        || curl_easy_setopt( easy, CURLOPT_NOPROGRESS, 0L ) )
    {
        return false;
    }

#ifdef _WIN32
    curl_easy_setopt( easy, CURLOPT_SSL_OPTIONS, static_cast<long>( CURLSSLOPT_NATIVE_CA ) );
#endif
    curl_easy_setopt( easy, CURLOPT_USERAGENT, "Junction datasheets" );
    long status = 0;
    return curl_easy_perform( easy ) == CURLE_OK
           && curl_easy_getinfo( easy, CURLINFO_RESPONSE_CODE, &status ) == CURLE_OK
           && status == 200 && PdfEnvelope( aTransfer.bytes, aTransfer.bytes );
}


// Publish only a complete PDF. Another editor or a user may have created the name since
// we checked it. Neither the temporary create nor the publish step replaces a file.
void publish( const fs::path& aFile, const TRANSFER& aTransfer )
{
    const std::string& bytes = aTransfer.bytes;
    const fs::path     dir = aFile.parent_path();
    const std::string  temp = ".junction-" + std::to_string( std::random_device{}() ) + ".tmp";

    if( aTransfer.generation != s_generation || !DATASHEET::DownloadsEnabled()
        || bytes.size() > allowance( aFile ) )
    {
        return;
    }

#ifdef _WIN32
    fs::create_directory( dir );

    // Pin the directory against renaming while we create and move the file. Never open a junction.
    HANDLE folder = CreateFileW( dir.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                 nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                                 nullptr );

    if( folder == INVALID_HANDLE_VALUE )
        return;

    BY_HANDLE_FILE_INFORMATION info;
    fs::path tmp = dir / temp;

    if( GetFileInformationByHandle( folder, &info ) && !( info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT ) )
    {
        HANDLE fd = CreateFileW( tmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr );

        if( fd != INVALID_HANDLE_VALUE )
        {
            DWORD wrote = 0;
            bool ok = WriteFile( fd, bytes.data(), static_cast<DWORD>( bytes.size() ), &wrote, nullptr );
            ok = CloseHandle( fd ) && ok && wrote == bytes.size();

            if( !ok || aTransfer.generation != s_generation || !MoveFileW( tmp.c_str(), aFile.c_str() ) )
                DeleteFileW( tmp.c_str() );
        }
    }

    CloseHandle( folder );
#else
    const std::string name = aFile.filename().string();
    constexpr int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    int root = open( dir.parent_path().c_str(), flags );

    if( root < 0 )
        return;

    mkdirat( root, "datasheets", 0755 );
    int folder = openat( root, "datasheets", flags );
    close( root );

    if( folder < 0 )
        return;

    int fd = openat( folder, temp.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0644 );

    if( fd >= 0 )
    {
        ssize_t wrote = write( fd, bytes.data(), bytes.size() );

        if( close( fd ) == 0 && wrote == static_cast<ssize_t>( bytes.size() ) && aTransfer.generation == s_generation )
            linkat( folder, temp.c_str(), folder, name.c_str(), 0 );

        unlinkat( folder, temp.c_str(), 0 );
    }

    close( folder );
#endif
}


void runDownloads()
{
    // Failed or incomplete responses also consume the transfer budget for this batch.
    std::map<fs::path, size_t> received;

    for( ;; )
    {
        JOB job;

        {
            std::lock_guard lock( s_mutex );

            if( s_pending.empty() )
            {
                s_running = false;
                return;
            }

            job = std::move( s_pending.front() );
            s_pending.pop_front();
        }

        try
        {
            fs::path file = job.project / "datasheets" / Filename( job.url );
            size_t& used = received[job.project];
            TRANSFER xfer{ job.generation, std::min( allowance( file ), MAX_PROJECT - used ), {} };

            if( xfer.limit )
            {
                bool ok = download( job, xfer );
                used += xfer.bytes.size();

                if( ok )
                    publish( file, xfer );
            }
        }
        catch( const std::exception& )
        {
            // Best effort. The original field remains usable on a read-only disk or a failed download.
        }
    }
}

} // namespace


void DATASHEET::DownloadMissing( const wxString& aProjectDir, const std::vector<wxString>& aUrls )
{
    fs::path dir = projectDir( aProjectDir );

    if( dir.empty() || aUrls.empty() || !DownloadsEnabled() )
        return;

    std::lock_guard lock( s_mutex );
    auto& seen = s_seen[dir];

    for( const wxString& field : aUrls )
    {
        if( seen.size() >= MAX_FILES )
            break;

        std::string url = directUrl( field );

        if( !url.empty() && seen.insert( url ).second )
            s_pending.push_back( { dir, std::move( url ), s_generation.load() } );
    }

    if( !s_running && !s_pending.empty() )
    {
        s_running = true;
        GetKiCadThreadPool().detach_task( runDownloads );
    }
}


void DATASHEET::CancelDownloads()
{
    std::lock_guard lock( s_mutex );
    ++s_generation;
    s_pending.clear();
    s_seen.clear();
}


wxString DATASHEET::LocalCopy( const wxString& aProjectDir, const wxString& aUrl )
{
    std::string url = directUrl( aUrl );
    fs::path dir = projectDir( aProjectDir );

    if( dir.empty() || url.empty() )
        return {};

    fs::path file = dir / "datasheets" / Filename( url );

    if( typeOf( dir ) != fs::file_type::directory || typeOf( file.parent_path() ) != fs::file_type::directory
        || typeOf( file ) != fs::file_type::regular )
    {
        return {};
    }

    std::error_code ec;
    uintmax_t size = fs::file_size( file, ec );

    if( ec || size < 13 || size > MAX_PDF )
        return {};

    std::ifstream in( file, std::ios::binary );
    char header[8];
    std::string tail( std::min<uintmax_t>( 1024, size ), '\0' );

    if( in.read( header, sizeof( header ) ) && in.seekg( size - tail.size() )
        && in.read( tail.data(), tail.size() ) && PdfEnvelope( { header, sizeof( header ) }, tail ) )
    {
        return FromFsPath( file );
    }

    return {};
}
