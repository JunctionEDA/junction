/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation; either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include <collab/collab_project.h>
#include <paths.h>

#include <collab/collab_rest.h>
#include <io/kicad/kicad_io_utils.h>

#include <wx/log.h>

#include <wx/arrstr.h>
#include <wx/dir.h>
#include <wx/filename.h>
#include <wx/mstream.h>
#include <wx/translation.h>
#include <wx/wfstream.h>
#include <wx/msgdlg.h>
#include <wx/zipstrm.h>
#include <wx/app.h>
#include <wx/weakref.h>
#include <wx/window.h>

#include <algorithm>
#include <map>
#include <set>
#include <thread>


static const wxChar* const traceCollab = wxT( "COLLAB" );


std::string COLLAB_PROJECT::ZipProjectFiles( const wxString& aProjectPath )
{
    // Recurse: hierarchical projects keep sub-sheets in subdirectories.  The
    // extension whitelist keeps backups, journals and outputs out of the upload.
    wxArrayString files;
    wxDir::GetAllFiles( aProjectPath, &files, wxEmptyString, wxDIR_FILES | wxDIR_DIRS );

    wxMemoryOutputStream memStream;
    int                  entries = 0;

    {
        wxZipOutputStream zipStream( memStream );

        for( size_t i = 0; i < files.GetCount(); ++i )
        {
            wxFileName fn( files[ i ] );
            wxString   ext = fn.GetExt().Lower();
            wxString   name = fn.GetFullName();

            // Design files, project-local libraries (.kicad_sym, .pretty footprints),
            // 3D models, SPICE / IBIS model files and library tables all travel with the
            // project; the type is detected from the extension here and again on the server.
            bool wanted = ext == wxS( "kicad_pro" ) || ext == wxS( "kicad_sch" )
                          || ext == wxS( "kicad_pcb" ) || ext == wxS( "kicad_sym" )
                          || ext == wxS( "kicad_mod" ) || ext == wxS( "kicad_dru" )
                          || ext == wxS( "kicad_wks" ) || ext == wxS( "step" )
                          || ext == wxS( "stp" ) || ext == wxS( "wrl" ) || ext == wxS( "wrz" )
                          || ext == wxS( "lib" ) || ext == wxS( "sub" ) || ext == wxS( "cir" )
                          || ext == wxS( "mod" ) || ext == wxS( "spice" ) || ext == wxS( "ibs" )
                          || name == wxS( "sym-lib-table" ) || name == wxS( "fp-lib-table" )
                          || name == wxS( "design-block-lib-table" );

            if( !wanted )
                continue;

            // Store the project-relative path (forward slashes) so sub-sheets
            // land where the peer's document map expects them.
            wxFileName rel( files[ i ] );
            rel.MakeRelativeTo( aProjectPath );
            wxString entryName = rel.GetFullPath( wxPATH_UNIX );

            // The extension whitelist alone let the sync folder through: its base copies of
            // the board and schematic went up as documents of their own (and backups and
            // local history hold design files too).  Nothing under those directories is
            // project content.
            bool localState = false;

            for( const wxString& dir : rel.GetDirs() )
            {
                if( dir.EndsWith( wxS( ".collab" ) ) || dir.EndsWith( wxS( "-backups" ) )
                    || dir.StartsWith( wxS( "." ) ) )
                {
                    localState = true;
                    break;
                }
            }

            if( localState )
                continue;

            wxFFileInputStream input( files[ i ] );

            if( !input.IsOk() )
                continue;

            zipStream.PutNextEntry( entryName );
            zipStream.Write( input );
            entries++;
        }

        if( !zipStream.Close() || entries == 0 )
            return std::string();
    }

    size_t size = memStream.GetSize();

    if( size == 0 )
        return std::string();

    std::string bytes;
    bytes.resize( size );
    memStream.CopyTo( bytes.data(), size );

    return bytes;
}


std::optional<nlohmann::json> COLLAB_PROJECT::CreateAndShare( const wxString& aServer,
                                                              const wxString& aToken,
                                                              const wxString& aProjectPath,
                                                              const wxString& aProjectName,
                                                              wxString& aShareUrl,
                                                              wxString& aError )
{
    std::string zipBytes = ZipProjectFiles( aProjectPath );

    if( zipBytes.empty() )
    {
        aError = _( "No project files found to share.  Save the project first." );
        return std::nullopt;
    }

    // The server's upload limit (server/src/http.rs MAX_TOTAL_BYTES).  More than this is cut off
    // while it is being sent, which reads as a lost connection, so it is said here instead.
    const size_t maxUpload = 500u * 1024 * 1024;

    if( zipBytes.size() > maxUpload )
    {
        aError = wxString::Format( _( "The project's files come to %.0f MB zipped, and an online project can hold "
                                      "500 MB.\n\nLeave out 3D models that are not needed, or split the project." ),
                                   zipBytes.size() / 1048576.0 );
        return std::nullopt;
    }

    COLLAB_REST::ERROR_INFO uploadError;

    std::optional<nlohmann::json> project =
            COLLAB_REST::CreateProject( aServer, aToken, aProjectName, zipBytes, &uploadError );

    if( !project )
    {
        aError = _( "Uploading the project to the collaboration server failed." );

        // The server's own reason (a file over the size limit, too many files, no room left)
        // is what the user can act on.
        if( !uploadError.message.IsEmpty() )
            aError += wxS( "\n\n" ) + uploadError.message;

        return std::nullopt;
    }

    wxString projectId = wxString::FromUTF8( project->value( "projectId", "" ) );

    std::optional<nlohmann::json> link =
            COLLAB_REST::CreateShareLink( aServer, aToken, projectId, wxS( "editor" ) );

    if( !link )
    {
        aError = _( "Creating the share link failed." );
        return std::nullopt;
    }

    aShareUrl = wxString::FromUTF8( link->value( "url", "" ) );

    // What was just uploaded is the online project: base the merge on it.
    SeedSyncBases( aProjectPath, aProjectName );

    return project;
}


void COLLAB_PROJECT::CreateAndShareAsync(
        wxWindow* aOwner, const wxString& aServer, const wxString& aToken,
        const wxString& aProjectPath, const wxString& aProjectName,
        std::function<void( std::optional<nlohmann::json>, const wxString&, const wxString& )> aDone )
{
    // Strings cross the thread boundary as UTF-8 so no wxString buffer is shared.
    std::string server = aServer.ToStdString( wxConvUTF8 );
    std::string token = aToken.ToStdString( wxConvUTF8 );
    std::string path = aProjectPath.ToStdString( wxConvUTF8 );
    std::string name = aProjectName.ToStdString( wxConvUTF8 );

    wxWeakRef<wxWindow> owner( aOwner );

    std::thread(
            [server, token, path, name, owner, aDone]()
            {
                wxString url;
                wxString error;

                std::optional<nlohmann::json> project;

                try
                {
                    project = CreateAndShare( wxString::FromUTF8( server ), wxString::FromUTF8( token ),
                                              wxString::FromUTF8( path ), wxString::FromUTF8( name ),
                                              url, error );
                }
                catch( ... )
                {
                    error = _( "Publishing the project failed." );
                }

                std::string urlStd = url.ToStdString( wxConvUTF8 );
                std::string errorStd = error.ToStdString( wxConvUTF8 );

                if( !wxTheApp )
                    return;

                wxTheApp->CallAfter(
                        [owner, aDone, project, urlStd, errorStd]()
                        {
                            // The window that asked is gone: nobody to tell.
                            if( !owner )
                                return;

                            aDone( project, wxString::FromUTF8( urlStd ),
                                   wxString::FromUTF8( errorStd ) );
                        } );
            } )
            .detach();
}


std::optional<nlohmann::json> COLLAB_PROJECT::ClaimAndFetch( const wxString& aServer,
                                                             const wxString& aToken,
                                                             const wxString& aLinkToken,
                                                             wxString& aError )
{
    std::optional<nlohmann::json> claim = COLLAB_REST::ClaimLink( aServer, aToken, aLinkToken );

    if( !claim )
    {
        aError = _( "The share link is invalid or has expired." );
        return std::nullopt;
    }

    wxString projectId = wxString::FromUTF8( claim->value( "projectId", "" ) );

    std::optional<nlohmann::json> project = COLLAB_REST::GetProject( aServer, aToken, projectId );

    if( !project )
    {
        aError = _( "Unable to fetch the shared project." );
        return std::nullopt;
    }

    return project;
}


wxString COLLAB_PROJECT::ParseLinkToken( const wxString& aInput )
{
    wxString input = aInput;
    input.Trim( true ).Trim( false );

    // The web landing page's "Open in KiCad" button uses this scheme.
    if( input.StartsWith( wxS( "kicad-collab://join/" ) ) )
        input = input.Mid( wxString( wxS( "kicad-collab://join/" ) ).length() );

    int pos = input.Find( wxS( "/j/" ) );

    if( pos != wxNOT_FOUND )
        input = input.Mid( pos + 3 );

    // Strip any trailing URL components.
    input = input.BeforeFirst( '/' ).BeforeFirst( '?' ).BeforeFirst( '#' );

    return input;
}


/**
 * A project file renamed on disk keeps its online link.  The link is kept in
 * <project name>.collab, so after a rename it sits under the old name: when this project
 * has no .collab folder of its own and the folder holds exactly one that belongs to no
 * project file any more, that one is this project's and takes the new name.  A folder
 * with several projects in it (each with its own project file) is left as it is.
 */
static void adoptRenamedCollabDir( const wxString& aProjectPath, const wxString& aProjectName )
{
    if( aProjectPath.IsEmpty() || aProjectName.IsEmpty() )
        return;

    wxFileName own( aProjectPath, wxEmptyString );
    own.AppendDir( aProjectName + wxS( ".collab" ) );

    if( own.DirExists()
        || !wxFileName( aProjectPath, aProjectName, wxS( "kicad_pro" ) ).FileExists() )
    {
        return;
    }

    wxDir folder( aProjectPath );

    if( !folder.IsOpened() )
        return;

    wxString orphan;
    wxString name;

    for( bool more = folder.GetFirst( &name, wxS( "*.collab" ), wxDIR_DIRS ); more;
         more = folder.GetNext( &name ) )
    {
        wxString stem = name.BeforeLast( '.' );

        wxFileName candidate( aProjectPath, wxEmptyString );
        candidate.AppendDir( name );

        if( stem.IsEmpty() || wxFileName( aProjectPath, stem, wxS( "kicad_pro" ) ).FileExists()
            || !wxFileName( candidate.GetPath(), wxS( "link.json" ) ).FileExists() )
        {
            continue;
        }

        if( !orphan.IsEmpty() )
            return; // more than one: which was this project's cannot be told

        orphan = candidate.GetPath();
    }

    if( !orphan.IsEmpty() )
        wxRenameFile( orphan, own.GetPath(), false );
}


static wxString collabDirPath( const wxString& aProjectPath, const wxString& aProjectName )
{
    adoptRenamedCollabDir( aProjectPath, aProjectName );

    wxFileName dir( aProjectPath, wxEmptyString );
    dir.AppendDir( aProjectName + wxS( ".collab" ) );

    return dir.GetPath();
}


static wxString localLinkPath( const wxString& aProjectPath, const wxString& aProjectName )
{
    return wxFileName( collabDirPath( aProjectPath, aProjectName ), wxS( "link.json" ) )
            .GetFullPath();
}


/// <project>.collab/base/<aRelPath>, or empty for a path that climbs out of it.
static wxString syncBasePath( const wxString& aProjectPath, const wxString& aProjectName,
                              const wxString& aRelPath )
{
    if( aRelPath.IsEmpty() )
        return wxEmptyString;

    wxFileName rel( aRelPath, wxPATH_UNIX );
    wxFileName file( collabDirPath( aProjectPath, aProjectName ), wxEmptyString );
    file.AppendDir( wxS( "base" ) );

    for( const wxString& dir : rel.GetDirs() )
    {
        if( dir == wxS( ".." ) )
            return wxEmptyString;

        file.AppendDir( dir );
    }

    file.SetFullName( rel.GetFullName() );

    return file.GetFullPath();
}


// The paths in the archive are POSIX, independently of the machine that opens it. They
// never name an absolute path, local collaboration state or a parent of the project.
static bool validRelativePath( const wxString& aPath )
{
    if( aPath.empty() || aPath.StartsWith( wxS( "/" ) ) || aPath.EndsWith( wxS( "/" ) )
        || aPath.Contains( wxS( "//" ) ) || aPath.Contains( wxS( ":" ) )
        || aPath.Contains( wxS( "\\" ) ) || aPath.find( wxChar( 0 ) ) != wxString::npos )
    {
        return false;
    }

    for( const wxString& component : wxSplit( aPath, '/' ) )
    {
        if( component == wxS( "." ) || component == wxS( ".." )
            || component.Lower().EndsWith( wxS( ".collab" ) ) )
        {
            return false;
        }
    }

    return true;
}


std::vector<wxString> COLLAB_PROJECT::ProjectFiles( const nlohmann::json& aProject )
{
    std::vector<wxString> files;
    bool                  listing = aProject.contains( "projectFiles" );
    auto                  entries = aProject.find( listing ? "projectFiles" : "docs" );

    if( entries == aProject.end() || !entries->is_array() )
        return files;

    for( const auto& entry : *entries )
    {
        if( !listing && !entry.contains( "path" ) )
            continue;

        const auto& value = listing ? entry : entry["path"];

        if( !value.is_string() )
            continue;

        wxString path = wxString::FromUTF8( value.get<std::string>() );

        if( validRelativePath( path ) && path.Lower().EndsWith( wxS( ".kicad_pro" ) )
            && !wxFileName( path, wxPATH_UNIX ).GetName().empty() )
        {
            files.push_back( path );
        }
    }

    std::sort( files.begin(), files.end(),
               []( const wxString& a, const wxString& b )
               {
                   if( a.Contains( "/" ) != b.Contains( "/" ) )
                       return !a.Contains( "/" );

                   return a < b;
               } );

    files.erase( std::unique( files.begin(), files.end() ), files.end() );
    return files;
}


wxString COLLAB_PROJECT::BoardLabel( const wxString& aFile, const std::vector<wxString>& aFiles )
{
    wxFileName file( aFile, wxPATH_UNIX );
    wxString   path = file.GetPath( wxPATH_GET_VOLUME, wxPATH_UNIX );

    if( !path.empty() && path.AfterLast( '/' ) == file.GetName()
        && std::find( aFiles.begin(), aFiles.end(), path + wxS( ".kicad_pro" ) ) == aFiles.end() )
    {
        return path;
    }

    return aFile.BeforeLast( '.' );
}


wxString COLLAB_PROJECT::SyncBasePath( const wxString& aProjectPath, const wxString& aProjectName,
                                       const wxString& aRelPath )
{
    return syncBasePath( aProjectPath, aProjectName, aRelPath );
}


static std::string readWholeFile( const wxString& aPath )
{
    if( aPath.IsEmpty() || !wxFileName::FileExists( aPath ) )
        return std::string();

    wxFFileInputStream in( aPath );

    if( !in.IsOk() )
        return std::string();

    std::string text;
    text.resize( in.GetLength() );
    in.Read( text.data(), text.size() );

    return text;
}


// A link stores the selected file and all project boundaries, so the same path conversion
// works when offline. A legacy link without this metadata is rooted at the local folder.
struct BOARD_SCOPE
{
    wxString              file;
    wxString              prefix;
    std::vector<wxString> projects;

    wxString Local( const wxString& aRemote ) const
    {
        wxString relative;

        if( !validRelativePath( aRemote ) || !aRemote.StartsWith( prefix, &relative )
            || relative.empty() )
        {
            return wxString();
        }

        for( const wxString& sibling : projects )
        {
            if( sibling == file )
                continue;

            wxString other = sibling.BeforeLast( '/' );

            if( !other.empty() )
                other += '/';

            // The closest enclosing project owns its subsheets and libraries. For
            // projects side by side in a folder, exclude the other project's main files.
            if( other.size() > prefix.size() && aRemote.StartsWith( other ) )
                return wxString();

            if( other == prefix && aRemote.BeforeLast( '.' ) == sibling.BeforeLast( '.' ) )
                return wxString();
        }

        return relative;
    }
};


static BOARD_SCOPE boardScope( const wxString& aPath, const wxString& aName )
{
    BOARD_SCOPE scope;
    auto        link = nlohmann::json::parse( readWholeFile( localLinkPath( aPath, aName ) ),
                                            nullptr, false );

    if( !link.contains( "projectFile" ) || !link["projectFile"].is_string() )
        return scope;

    scope.file = wxString::FromUTF8( link["projectFile"].get<std::string>() );

    if( !validRelativePath( scope.file ) )
        return {};

    scope.projects = COLLAB_PROJECT::ProjectFiles( link );
    scope.prefix = scope.file.BeforeLast( '/' );

    if( !scope.prefix.empty() )
        scope.prefix += '/';

    return scope;
}


wxString COLLAB_PROJECT::RemoteDirectory( const wxString& aProjectPath, const wxString& aProjectName )
{
    return boardScope( aProjectPath, aProjectName ).file.BeforeLast( '/' );
}


wxString COLLAB_PROJECT::RemotePath( const wxString& aProjectPath, const wxString& aProjectName,
                                     const wxString& aLocalRelPath )
{
    BOARD_SCOPE scope = boardScope( aProjectPath, aProjectName );
    wxString    remote = scope.prefix + aLocalRelPath;

    return scope.Local( remote ).empty() ? wxString() : remote;
}


wxString COLLAB_PROJECT::LocalPath( const wxString& aProjectPath, const wxString& aProjectName,
                                    const wxString& aRemoteRelPath )
{
    return boardScope( aProjectPath, aProjectName ).Local( aRemoteRelPath );
}


void COLLAB_PROJECT::WriteSyncBase( const wxString& aProjectPath, const wxString& aProjectName,
                                    const wxString& aRelPath, const std::string& aText )
{
    wxFileName file( syncBasePath( aProjectPath, aProjectName, aRelPath ) );

    if( file.GetFullPath().IsEmpty() )
        return;

    if( !file.DirExists()
        && !wxFileName::Mkdir( file.GetPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
    {
        return;
    }

    wxFFileOutputStream out( file.GetFullPath() );

    if( out.IsOk() )
        out.Write( aText.data(), aText.size() );
}


std::string COLLAB_PROJECT::ReadSyncBase( const wxString& aProjectPath,
                                          const wxString& aProjectName,
                                          const wxString& aRelPath )
{
    return readWholeFile( syncBasePath( aProjectPath, aProjectName, aRelPath ) );
}


void COLLAB_PROJECT::RefreshSyncBaseFromDisk( const wxString& aProjectPath,
                                              const wxString& aProjectName,
                                              const wxString& aRelPath )
{
    wxFileName doc( aProjectPath + wxFileName::GetPathSeparator()
                    + wxFileName( aRelPath, wxPATH_UNIX ).GetFullPath() );

    std::string text = readWholeFile( doc.GetFullPath() );

    if( !text.empty() )
        WriteSyncBase( aProjectPath, aProjectName, aRelPath, text );
}


void COLLAB_PROJECT::SeedSyncBases( const wxString& aProjectPath, const wxString& aProjectName )
{
    BOARD_SCOPE   scope = boardScope( aProjectPath, aProjectName );
    wxArrayString files;
    wxDir::GetAllFiles( aProjectPath, &files, wxEmptyString, wxDIR_FILES | wxDIR_DIRS );

    for( const wxString& path : files )
    {
        wxFileName fn( path );
        wxString   ext = fn.GetExt().Lower();

        if( ext != wxS( "kicad_pcb" ) && ext != wxS( "kicad_sch" ) )
            continue;

        wxFileName rel( path );
        rel.MakeRelativeTo( aProjectPath );

        // Not the copies inside .collab/base itself, backups, or local history.
        bool skip = false;

        for( const wxString& dir : rel.GetDirs() )
        {
            if( dir.EndsWith( wxS( ".collab" ) ) || dir.EndsWith( wxS( "-backups" ) )
                || dir.StartsWith( wxS( "." ) ) )
            {
                skip = true;
                break;
            }
        }

        wxString local = rel.GetFullPath( wxPATH_UNIX );

        if( !skip && !scope.Local( scope.prefix + local ).empty() )
            RefreshSyncBaseFromDisk( aProjectPath, aProjectName, local );
    }
}


std::vector<std::pair<wxString, wxString>>
COLLAB_PROJECT::FindLocalRenames( const wxString& aProjectPath, const wxString& aProjectName,
                                  const nlohmann::json& aDocs )
{
    std::vector<std::pair<wxString, wxString>> renames;

    if( aProjectPath.IsEmpty() || !aDocs.is_array() || !wxFileName::DirExists( aProjectPath ) )
        return renames;

    static const wxString kinds[] = { wxS( "kicad_pro" ), wxS( "kicad_sch" ), wxS( "kicad_pcb" ) };

    BOARD_SCOPE scope = boardScope( aProjectPath, aProjectName );

    auto localFile =
            [&]( const wxString& aRel )
            {
                return aProjectPath + wxFileName::GetPathSeparator()
                       + wxFileName( aRel, wxPATH_UNIX ).GetFullPath();
            };

    for( const wxString& kind : kinds )
    {
        std::set<wxString>    known;
        std::vector<wxString> missing;
        std::vector<wxString> appeared;

        for( const nlohmann::json& doc : aDocs )
        {
            wxString path = scope.Local( wxString::FromUTF8( doc.value( "path", "" ) ) );

            // Files shared from outside the folder (../lib/...) are not this copy's to rename.
            if( path.IsEmpty() || path.Contains( wxS( ".." ) )
                || wxFileName( path, wxPATH_UNIX ).GetExt().Lower() != kind )
            {
                continue;
            }

            known.insert( path );

            // A document this copy never held (someone added a sheet online) is not a local
            // rename either: boards and schematics that were here have a sync base.
            if( !wxFileName::FileExists( localFile( path ) )
                && ( kind == wxS( "kicad_pro" )
                     || !ReadSyncBase( aProjectPath, aProjectName, path ).empty() ) )
            {
                missing.push_back( path );
            }
        }

        if( missing.empty() )
            continue;

        wxArrayString files;
        wxDir::GetAllFiles( aProjectPath, &files, wxS( "*." ) + kind, wxDIR_FILES | wxDIR_DIRS );

        for( const wxString& file : files )
        {
            wxFileName rel( file );
            rel.MakeRelativeTo( aProjectPath );

            bool localState = false;

            for( const wxString& dir : rel.GetDirs() )
            {
                if( dir.EndsWith( wxS( ".collab" ) ) || dir.EndsWith( wxS( "-backups" ) )
                    || dir.StartsWith( wxS( "." ) ) )
                {
                    localState = true;
                    break;
                }
            }

            wxString path = rel.GetFullPath( wxPATH_UNIX );

            if( !localState && !rel.GetName().StartsWith( wxS( "_autosave-" ) )
                && !known.count( path ) && !scope.Local( scope.prefix + path ).empty() )
            {
                appeared.push_back( path );
            }
        }

        // A new file that is byte for byte what a missing one was when it last matched the
        // online project is that file under a new name.
        for( auto m = missing.begin(); m != missing.end(); )
        {
            std::string base = ReadSyncBase( aProjectPath, aProjectName, *m );
            auto        hit = appeared.end();
            int         hits = 0;

            if( !base.empty() )
            {
                for( auto a = appeared.begin(); a != appeared.end(); ++a )
                {
                    if( readWholeFile( localFile( *a ) ) == base )
                    {
                        hit = a;
                        hits++;
                    }
                }
            }

            if( hits == 1 )
            {
                renames.emplace_back( scope.prefix + *m, scope.prefix + *hit );
                appeared.erase( hit );
                m = missing.erase( m );
            }
            else
            {
                ++m;
            }
        }

        // Edited since, or never based: one gone and one new of the same kind is a rename.
        if( missing.size() == 1 && appeared.size() == 1 )
            renames.emplace_back( scope.prefix + missing.front(), scope.prefix + appeared.front() );
    }

    return renames;
}


bool COLLAB_PROJECT::ReconcileLocalRenames( const wxString& aServer, const wxString& aToken,
                                            const wxString& aProjectPath,
                                            const wxString& aProjectName,
                                            nlohmann::json& aProject )
{
    if( !aProject.contains( "docs" ) || !aProject[ "docs" ].is_array() )
        return false;

    std::vector<std::pair<wxString, wxString>> renames =
            FindLocalRenames( aProjectPath, aProjectName, aProject[ "docs" ] );

    if( renames.empty() )
        return false;

    wxString projectId = wxString::FromUTF8( aProject.value( "projectId", "" ) );

    std::optional<nlohmann::json> answer =
            COLLAB_REST::ReportRenames( aServer, aToken, projectId, renames );

    if( !answer || !answer->value( "ok", false ) )
    {
        wxLogTrace( traceCollab, wxS( "local renames were not accepted by the server" ) );
        return false;
    }

    wxString renamedProject;

    for( const auto& [from, to] : renames )
    {
        for( nlohmann::json& doc : aProject[ "docs" ] )
        {
            if( wxString::FromUTF8( doc.value( "path", "" ) ) == from )
                doc[ "path" ] = to.ToStdString( wxConvUTF8 );
        }

        // Only the selected .kicad_pro can change this copy's link. Keep the old scope
        // until the bases of any schematic and PCB renamed with it have also moved.
        if( to.Lower().EndsWith( wxS( ".kicad_pro" ) )
            && LocalPath( aProjectPath, aProjectName, to ) == aProjectName + wxS( ".kicad_pro" ) )
        {
            renamedProject = to;
        }

        // The base follows the file, so the next merge still has its third side.
        wxString oldBase = syncBasePath( aProjectPath, aProjectName,
                                           LocalPath( aProjectPath, aProjectName, from ) );
        wxString newBase = syncBasePath( aProjectPath, aProjectName,
                                           LocalPath( aProjectPath, aProjectName, to ) );

        if( !oldBase.IsEmpty() && !newBase.IsEmpty() && wxFileName::FileExists( oldBase ) )
        {
            wxFileName target( newBase );

            if( target.DirExists()
                || wxFileName::Mkdir( target.GetPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
            {
                wxRenameFile( oldBase, newBase, true );
            }
        }

        wxLogTrace( traceCollab, wxS( "local rename '%s' -> '%s' reported" ), from, to );
    }

    if( !renamedProject.empty() )
    {
        wxString server;
        wxString pro = wxFileName( aProjectPath, renamedProject.AfterLast( '/' ) ).GetFullPath();

        // Re-check the link after the request. The user might have unlinked this copy
        // or opened another one in the meantime. Never replace a still usable anchor.
        if( ReadLocalLink( aProjectPath, aProjectName, server ) == projectId && server == aServer
            && LinkBoard( pro, aServer, projectId, renamedProject, ProjectFiles( aProject ) )
            && FindLocalCopy( projectId ).empty() )
        {
            RecordLocalCopy( projectId, pro );
        }
    }

    return true;
}


void COLLAB_PROJECT::UnlinkLocalProject( const wxString& aProjectPath,
                                         const wxString& aProjectName )
{
    wxString server;
    wxString projectId = ReadLocalLink( aProjectPath, aProjectName, server );

    if( !projectId.IsEmpty() )
        ForgetLocalCopy( projectId );

    wxString dir = collabDirPath( aProjectPath, aProjectName );

    if( wxFileName::DirExists( dir ) )
        wxFileName::Rmdir( dir, wxPATH_RMDIR_RECURSIVE );
}


static bool writeLink( const wxString& aProjectPath, const wxString& aProjectName,
                       const wxString& aServer, const wxString& aProjectId,
                       const wxString& aFile, const std::vector<wxString>& aFiles )
{
    wxFileName file( localLinkPath( aProjectPath, aProjectName ) );

    if( wxFileName::Exists( file.GetPath(), wxFILE_EXISTS_SYMLINK )
        || wxFileName::Exists( file.GetFullPath(), wxFILE_EXISTS_SYMLINK )
        || ( !file.DirExists() && !wxFileName::Mkdir( file.GetPath(), wxS_DIR_DEFAULT,
                                                      wxPATH_MKDIR_FULL ) ) )
    {
        return false;
    }

    nlohmann::json link = {
        { "server", aServer.ToStdString( wxConvUTF8 ) },
        { "projectId", aProjectId.ToStdString( wxConvUTF8 ) },
    };

    if( !aFile.empty() )
    {
        link["projectFile"] = aFile.ToStdString( wxConvUTF8 );

        for( const wxString& path : aFiles )
            link["projectFiles"].push_back( path.ToStdString( wxConvUTF8 ) );
    }

    wxFFileOutputStream out( file.GetFullPath() );

    if( !out.IsOk() )
        return false;

    std::string text = link.dump( 2 );
    out.Write( text.data(), text.size() );
    return out.IsOk() && out.Close();
}


void COLLAB_PROJECT::WriteLocalLink( const wxString& aProjectPath, const wxString& aProjectName,
                                     const wxString& aServer, const wxString& aProjectId )
{
    // The editors can re-write the link when rejoining. Keep its board selection in that case.
    BOARD_SCOPE scope;
    wxString    server;

    if( ReadLocalLink( aProjectPath, aProjectName, server ) == aProjectId && server == aServer )
        scope = boardScope( aProjectPath, aProjectName );

    writeLink( aProjectPath, aProjectName, aServer, aProjectId, scope.file, scope.projects );
}


static wxString localArchiveFile( const wxString& aDir, const wxString& aFile )
{
    if( !validRelativePath( aFile ) )
        return wxString();

    wxFileName rel( aFile, wxPATH_UNIX );
    wxFileName target( aDir, wxEmptyString );

    for( const wxString& dir : rel.GetDirs() )
    {
        target.AppendDir( dir );

        if( wxFileName::Exists( target.GetPath(), wxFILE_EXISTS_SYMLINK ) )
            return wxString();
    }

    target.SetFullName( rel.GetFullName() );

    if( wxFileName::Exists( target.GetFullPath(), wxFILE_EXISTS_SYMLINK ) )
        return wxString();

    return target.GetFullPath();
}


wxString COLLAB_PROJECT::BoardCopy( const wxString& aRecorded, const wxString& aProjectFile,
                                    const std::vector<wxString>& aFiles )
{
    if( aRecorded.empty() || aProjectFile.empty() )
        return aRecorded;

    if( std::find( aFiles.begin(), aFiles.end(), aProjectFile ) == aFiles.end() )
        return wxString();

    wxFileName  anchor( aRecorded );
    BOARD_SCOPE scope = boardScope( anchor.GetPath(), anchor.GetName() );

    // A previous client can have reported the rename and kept the old name in link.json.
    // Trust the new anchor only in the same folder and only once the listing agrees.
    if( !scope.file.empty() && std::find( aFiles.begin(), aFiles.end(), scope.file ) == aFiles.end() )
    {
        wxString current = scope.prefix + anchor.GetFullName();

        if( std::find( aFiles.begin(), aFiles.end(), current ) != aFiles.end() )
            scope.file = current;
    }

    // New links state the exact project file. Older downloads linked just the first file
    // encountered in the zip. Match its full suffix and prefer the root that contains the
    // other project files, even if more than one board has that name.
    if( aFiles.size() == 1 && !aProjectFile.Contains( "/" )
        && !scope.file.Contains( "/" ) )
    {
        return aRecorded; // an existing single-board copy can have a local rename pending
    }

    wxString best;
    int      matches = 0;

    for( const wxString& file : scope.file.empty() ? aFiles : std::vector<wxString>{ scope.file } )
    {
        wxFileName rel( file, wxPATH_UNIX );
        wxFileName root( anchor );

        if( rel.GetFullName() != anchor.GetFullName() || root.GetDirCount() < rel.GetDirCount() )
            continue;

        for( size_t i = 0; i < rel.GetDirCount(); ++i )
            root.RemoveLastDir();

        if( root.GetDirCount() == 0 || localArchiveFile( root.GetPath(), file ) != aRecorded )
            continue;

        if( !scope.file.empty() )
        {
            best = root.GetPath();
            break;
        }

        int count = 0;

        for( const wxString& path : aFiles )
        {
            wxString full = localArchiveFile( root.GetPath(), path );

            if( !full.empty() && wxFileName::FileExists( full ) )
                ++count;
        }

        if( count > matches )
        {
            matches = count;
            best = root.GetPath();
        }
    }

    if( best.empty() )
        return wxString();

    wxString path = localArchiveFile( best, aProjectFile );
    return !path.empty() && wxFileName::FileExists( path ) ? path : wxString();
}


bool COLLAB_PROJECT::LinkBoard( const wxString& aProFile, const wxString& aServer,
                                const wxString& aProjectId, const wxString& aProjectFile,
                                const std::vector<wxString>& aFiles )
{
    if( aProjectFile.empty() )
        return true;

    wxFileName pro( aProFile );
    wxString   server;
    wxString   linked = ReadLocalLink( pro.GetPath(), pro.GetName(), server );

    bool singleRoot = aFiles.size() == 1 && !aProjectFile.Contains( "/" )
                      && linked == aProjectId;

    if( !pro.FileExists() || ( !singleRoot && pro.GetFullName() != aProjectFile.AfterLast( '/' ) )
        || !validRelativePath( aProjectFile )
        || std::find( aFiles.begin(), aFiles.end(), aProjectFile ) == aFiles.end()
        || ( !linked.empty() && ( linked != aProjectId || server != aServer ) ) )
    {
        return false;
    }

    BOARD_SCOPE scope = boardScope( pro.GetPath(), pro.GetName() );

    // Do not let two distinct online paths that alias on this filesystem share a link.
    if( !scope.file.empty() && scope.file != aProjectFile
        && std::find( aFiles.begin(), aFiles.end(), scope.file ) != aFiles.end() )
    {
        return false;
    }

    if( linked == aProjectId && scope.file == aProjectFile && scope.projects == aFiles )
        return true;

    if( singleRoot && scope.file.empty() )
        return true;

    return writeLink( pro.GetPath(), pro.GetName(), aServer, aProjectId, aProjectFile, aFiles );
}


wxString COLLAB_PROJECT::ReadLocalLink( const wxString& aProjectPath,
                                        const wxString& aProjectName, wxString& aServer )
{
    wxFileName file( localLinkPath( aProjectPath, aProjectName ) );

    if( !file.FileExists() )
        return wxEmptyString;

    wxFFileInputStream in( file.GetFullPath() );

    if( !in.IsOk() )
        return wxEmptyString;

    std::string text;
    text.resize( in.GetLength() );
    in.Read( text.data(), text.size() );

    try
    {
        nlohmann::json link = nlohmann::json::parse( text );

        aServer = wxString::FromUTF8( link.value( "server", "" ) );

        while( aServer.EndsWith( wxS( "/" ) ) )
            aServer.RemoveLast();

        // Folders linked before the default server moved to junctioneda.com still name an
        // old host.  It is the same backend with the same projects, so such a link counts as
        // the current default; otherwise the editors see a different server and skip sync.
        static const wxString legacyHosts[] = {
            wxS( "https://kicad.notaroomba.dev" ),
            wxS( "https://kicad-collab-production.up.railway.app" ),
        };

        for( const wxString& legacy : legacyHosts )
        {
            if( aServer.IsSameAs( legacy, false ) )
            {
                aServer = wxS( "https://junctioneda.com" );
                break;
            }
        }

        return wxString::FromUTF8( link.value( "projectId", "" ) );
    }
    catch( ... )
    {
        return wxEmptyString;
    }
}


static wxString localCopiesPathIn( const wxString& aRegistryDir )
{
    return wxFileName( aRegistryDir, wxS( "collab-local-copies.json" ) ).GetFullPath();
}


void COLLAB_PROJECT::RecordLocalCopy( const wxString& aProjectId, const wxString& aProFile )
{
    RecordLocalCopyIn( PATHS::GetUserSettingsPath(), aProjectId, aProFile );
}


wxString COLLAB_PROJECT::FindLocalCopy( const wxString& aProjectId )
{
    return FindLocalCopyIn( PATHS::GetUserSettingsPath(), aProjectId );
}


void COLLAB_PROJECT::ForgetLocalCopy( const wxString& aProjectId )
{
    ForgetLocalCopyIn( PATHS::GetUserSettingsPath(), aProjectId );
}


bool COLLAB_PROJECT::IsLinked( const wxString& aProjectPath, const wxString& aProjectName )
{
    wxString server;
    return !ReadLocalLink( aProjectPath, aProjectName, server ).IsEmpty();
}


void COLLAB_PROJECT::WriteCachedProject( const wxString& aProjectPath,
                                         const wxString& aProjectName,
                                         const nlohmann::json& aProject )
{
    wxFileName file( collabDirPath( aProjectPath, aProjectName ), wxS( "project.json" ) );

    if( !file.DirExists() )
        return;     // not a linked copy

    // Only what a session needs to start; the rest (members, sharing) is the server's
    // business and has no place in a file that travels with the project folder.
    nlohmann::json kept = {
        { "projectId", aProject.value( "projectId", "" ) },
        { "ownerId", aProject.value( "ownerId", 0LL ) },
        { "docs", nlohmann::json::array() },
    };

    if( aProject.contains( "docs" ) && aProject[ "docs" ].is_array() )
    {
        for( const nlohmann::json& doc : aProject[ "docs" ] )
        {
            if( !doc.is_object() )
                continue;

            kept[ "docs" ].push_back( {
                { "docId", doc.value( "docId", "" ) },
                { "path", doc.value( "path", "" ) },
                { "docType", doc.value( "docType", "" ) },
            } );
        }
    }

    std::string text = kept.dump( 2 );

    if( readWholeFile( file.GetFullPath() ) == text )
        return;

    wxFFileOutputStream out( file.GetFullPath() );

    if( out.IsOk() )
        out.Write( text.data(), text.size() );
}


std::optional<nlohmann::json> COLLAB_PROJECT::ReadCachedProject( const wxString& aProjectPath,
                                                                 const wxString& aProjectName,
                                                                 const wxString& aProjectId )
{
    wxFileName file( collabDirPath( aProjectPath, aProjectName ), wxS( "project.json" ) );

    std::string text = readWholeFile( file.GetFullPath() );

    if( text.empty() )
        return std::nullopt;

    try
    {
        nlohmann::json project = nlohmann::json::parse( text );

        if( project.is_object()
            && wxString::FromUTF8( project.value( "projectId", "" ) ) == aProjectId
            && project.contains( "docs" ) && project[ "docs" ].is_array() )
        {
            return project;
        }
    }
    catch( ... )
    {
    }

    return std::nullopt;
}


bool COLLAB_PROJECT::ConfirmRelink( wxWindow* aParent, const wxString& aProjectPath,
                                    const wxString& aProjectName, const wxString& aNewProjectId )
{
    wxString server;
    wxString current = ReadLocalLink( aProjectPath, aProjectName, server );

    if( current.IsEmpty() || current == aNewProjectId )
        return true;

    int answer = wxMessageBox(
            _( "This project folder is already synced with a different online project.\n\n"
               "A folder can follow only one online project.  Link it to the new one instead?  "
               "The previous link is dropped (the online project itself is not changed), and "
               "edits made here since the last sync are merged into the new project." ),
            _( "Join Online Project" ), wxYES_NO | wxNO_DEFAULT | wxICON_WARNING, aParent );

    if( answer != wxYES )
        return false;

    // The registry maps a project id to its local copy; the old id must not keep claiming
    // this folder or "Open" from the online list lands two projects in it.
    ForgetLocalCopy( current );
    return true;
}


void COLLAB_PROJECT::ForgetLocalCopyIn( const wxString& aRegistryDir, const wxString& aProjectId )
{
    std::string text = readWholeFile( localCopiesPathIn( aRegistryDir ) );

    if( text.empty() )
        return;

    nlohmann::json map;

    try
    {
        map = nlohmann::json::parse( text );
    }
    catch( ... )
    {
        return;
    }

    if( !map.is_object() || !map.contains( aProjectId.ToStdString( wxConvUTF8 ) ) )
        return;

    map.erase( aProjectId.ToStdString( wxConvUTF8 ) );

    wxFFileOutputStream out( localCopiesPathIn( aRegistryDir ) );

    if( out.IsOk() )
    {
        std::string dump = map.dump( 2 );
        out.Write( dump.data(), dump.size() );
    }
}


void COLLAB_PROJECT::RecordLocalCopyIn( const wxString& aRegistryDir, const wxString& aProjectId,
                                        const wxString& aProFile )
{
    nlohmann::json map = nlohmann::json::object();

    if( wxFileName::FileExists( localCopiesPathIn( aRegistryDir ) ) )
    {
        wxFFileInputStream in( localCopiesPathIn( aRegistryDir ) );

        if( in.IsOk() )
        {
            std::string text;
            text.resize( in.GetLength() );
            in.Read( text.data(), text.size() );

            try
            {
                map = nlohmann::json::parse( text );
            }
            catch( ... )
            {
                map = nlohmann::json::object();
            }
        }
    }

    if( !map.is_object() )
        map = nlohmann::json::object();

    // One folder, one project: whatever other id claimed this .kicad_pro loses it (a folder
    // re-published or re-joined used to be listed under both ids).
    const std::string proFile = aProFile.ToStdString( wxConvUTF8 );

    for( auto it = map.begin(); it != map.end(); )
    {
        if( it.key() != aProjectId.ToStdString( wxConvUTF8 ) && it.value().is_string()
            && it.value().get<std::string>() == proFile )
        {
            it = map.erase( it );
        }
        else
        {
            ++it;
        }
    }

    map[ aProjectId.ToStdString( wxConvUTF8 ) ] = proFile;

    wxFFileOutputStream out( localCopiesPathIn( aRegistryDir ) );

    if( out.IsOk() )
    {
        std::string text = map.dump( 2 );
        out.Write( text.data(), text.size() );
    }
}


wxString COLLAB_PROJECT::FindLocalCopyIn( const wxString& aRegistryDir,
                                          const wxString& aProjectId )
{
    if( !wxFileName::FileExists( localCopiesPathIn( aRegistryDir ) ) )
        return wxEmptyString;

    wxFFileInputStream in( localCopiesPathIn( aRegistryDir ) );

    if( !in.IsOk() )
        return wxEmptyString;

    std::string text;
    text.resize( in.GetLength() );
    in.Read( text.data(), text.size() );

    wxString proFile;

    try
    {
        nlohmann::json map = nlohmann::json::parse( text );

        if( !map.is_object() )
            return wxEmptyString;

        proFile = wxString::FromUTF8(
                map.value( aProjectId.ToStdString( wxConvUTF8 ), std::string() ) );
    }
    catch( ... )
    {
        return wxEmptyString;
    }

    if( proFile.IsEmpty() || !wxFileName::FileExists( proFile ) )
        return wxEmptyString;

    // The directory must still be linked to this project: a moved or
    // repurposed copy must not be silently reused.
    wxFileName pro( proFile );
    wxString   server;
    wxString   linkedId = ReadLocalLink( pro.GetPath(), pro.GetName(), server );

    if( linkedId != aProjectId )
        return wxEmptyString;

    return proFile;
}


std::map<wxString, wxString> COLLAB_PROJECT::EnsureLibraryFolders( const wxString& aProjectPath )
{
    std::map<wxString, wxString> empty;
    wxFileName                   table( aProjectPath, wxS( "fp-lib-table" ) );

    if( !table.FileExists() )
        return empty;

    wxLogNull         noLog;
    wxFFileInputStream in( table.GetFullPath() );

    if( !in.IsOk() || in.GetLength() <= 0 || in.GetLength() > 4 * 1024 * 1024 )
        return empty;

    std::string bytes( static_cast<size_t>( in.GetLength() ), '\0' );
    in.Read( bytes.data(), bytes.size() );

    wxString text = wxString::FromUTF8( bytes.data(), in.LastRead() );

    // One row per "(lib ": (name X)(type KiCad)(uri "${KIPRJMOD}/x.pretty"), with or without
    // quotes; older tables write the variable as $(KIPRJMOD).
    auto field = []( const wxString& aRow, const wxString& aKey ) -> wxString
    {
        size_t at = aRow.find( wxS( "(" ) + aKey );

        if( at == wxString::npos )
            return wxEmptyString;

        at += aKey.length() + 1;

        while( at < aRow.length() && wxIsspace( aRow[at] ) )
            at++;

        if( at < aRow.length() && aRow[at] == '"' )
        {
            wxString value;

            for( at++; at < aRow.length() && aRow[at] != '"'; at++ )
            {
                if( aRow[at] == '\\' && at + 1 < aRow.length() )
                    at++;

                value += aRow[at];
            }

            return value;
        }

        const size_t end = aRow.find( wxS( ')' ), at );
        return end == wxString::npos ? wxString() : aRow.Mid( at, end - at ).Trim();
    };

    // A table written on one line still splits at each row's opening.
    text.Replace( wxS( "(lib " ), wxS( "\n(lib " ) );

    const wxArrayString rows = wxSplit( text, '\n', '\0' );

    for( wxString row : rows )
    {
        if( !row.Trim( false ).StartsWith( wxS( "(lib " ) ) )
            continue;

        const wxString name = field( row, wxS( "name" ) );
        wxString       rel = field( row, wxS( "uri" ) );

        if( rel.StartsWith( wxS( "${KIPRJMOD}/" ) ) || rel.StartsWith( wxS( "$(KIPRJMOD)/" ) ) )
            rel = rel.Mid( 12 );
        else
            continue;

        // Only plain folders below the project: no escapes, variables or parent steps.
        if( rel.IsEmpty() || !rel.Lower().EndsWith( wxS( ".pretty" ) ) || rel.Contains( wxS( ".." ) )
            || rel.Contains( wxS( "$" ) ) || rel.Contains( wxS( "\\" ) ) || rel.Contains( wxS( ":" ) )
            || rel.StartsWith( wxS( "/" ) ) )
        {
            continue;
        }

        wxFileName dir = wxFileName::DirName( aProjectPath );

        for( const wxString& part : wxSplit( rel, '/', '\0' ) )
        {
            if( !part.IsEmpty() )
                dir.AppendDir( part );
        }

        if( wxFileName::FileExists( dir.GetPath() ) )
            continue;

        if( !dir.DirExists() )
            wxFileName::Mkdir( dir.GetPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

        if( !name.IsEmpty() && dir.DirExists()
            && wxDir::FindFirst( dir.GetPath(), wxS( "*.kicad_mod" ), wxDIR_FILES ).IsEmpty() )
        {
            empty[name] = dir.GetPath();
        }
    }

    return empty;
}


bool COLLAB_PROJECT::DownloadAndExtract( const wxString& aServer, const wxString& aToken,
                                         const wxString& aProjectId,
                                         const wxString& aProjectName,
                                         const wxString& aTargetDir, wxString& aProFile,
                                         wxString& aError, const wxString& aProjectFile )
{
    aProFile.clear();

    std::optional<std::string> archive =
            COLLAB_REST::DownloadArchive( aServer, aToken, aProjectId );

    if( !archive )
    {
        aError = _( "Unable to download the shared project." );
        return false;
    }

    // A folder the system will not let us write to (a read-only location, or on macOS a
    // Documents / Desktop / Downloads folder the user has not allowed this app into) must
    // stop the download with one clear message.  Skipping the files that fail left a
    // half-empty folder and a string of "can't open file" errors from the project load.
    auto cannotWrite =
            [&]( const wxString& aPath )
            {
                aError = wxString::Format( _( "The project could not be saved to\n\n%s\n\n"
                                              "Junction is not allowed to write there." ),
                                           aPath );
#ifdef __WXMAC__
                aError += wxS( "\n\n" );
                aError += _( "If macOS asked whether Junction may access this folder, choose "
                             "Allow, or turn it on in System Settings > Privacy & Security > "
                             "Files and Folders > Junction, then open the project again." );
#else
                aError += wxS( "\n\n" );
                aError += _( "Check the folder's permissions, or use Open In Folder... to keep "
                             "the copy somewhere else." );
#endif
                // Leave no empty folder behind (a folder holding anything is kept as it is).
                if( wxFileName::DirExists( aTargetDir ) )
                    wxFileName::Rmdir( aTargetDir );

                return false;
            };

    // The failures below are reported through aError, not as a pile of log errors.
    wxLogNull noLog;

    if( !wxFileName::DirExists( aTargetDir )
        && !wxFileName::Mkdir( aTargetDir, wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
    {
        return cannotWrite( aTargetDir );
    }

    if( !wxFileName::IsDirWritable( aTargetDir ) )
        return cannotWrite( aTargetDir );

    wxMemoryInputStream memStream( archive->data(), archive->size() );
    wxZipInputStream    zipStream( memStream );

    std::unique_ptr<wxZipEntry> entry;
    std::vector<wxString>        projects;

    while( entry.reset( zipStream.GetNextEntry() ), entry )
    {
        if( entry->IsDir() )
            continue;

        // The server sanitizes uploads, but never trust archive paths anyway.
        wxString name = entry->GetName( wxPATH_UNIX );

        wxString targetPath = localArchiveFile( aTargetDir, name );

        if( targetPath.empty() )
            continue;

        wxFileName target( targetPath );

        if( !target.DirExists()
            && !wxFileName::Mkdir( target.GetPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
        {
            return cannotWrite( target.GetPath() );
        }

        // A join writes archive entries verbatim, so it is the one design-file write that cannot
        // honour the format version the local file was kept at.  Say so rather than letting a
        // preserved-version project silently acquire the uploader's newer stamp.
        const int previousVersion = KICAD_FORMAT::FileFormatVersionStamp( target.GetFullPath() );

        {
            wxFFileOutputStream out( target.GetFullPath() );

            if( !out.IsOk() )
                return cannotWrite( target.GetFullPath() );

            zipStream.Read( out );

            if( !out.IsOk() || !out.Close() )
                return cannotWrite( target.GetFullPath() );
        }

        if( previousVersion > 0 )
        {
            const int newVersion = KICAD_FORMAT::FileFormatVersionStamp( target.GetFullPath() );

            if( newVersion > previousVersion )
            {
                wxLogTrace( traceCollab,
                            wxS( "join raised '%s' file format version %d -> %d" ),
                            target.GetFullName(), previousVersion, newVersion );
            }
        }

        if( target.GetExt().Lower() == wxS( "kicad_pro" ) )
            projects.push_back( name );
    }

    std::sort( projects.begin(), projects.end() );
    std::stable_partition( projects.begin(), projects.end(),
                           []( const wxString& path ) { return !path.Contains( "/" ); } );

    if( !aProjectFile.empty()
        && std::find( projects.begin(), projects.end(), aProjectFile ) == projects.end() )
    {
        aError = wxString::Format( _( "The download does not contain '%s'. Refresh Online Projects "
                                     "and try again." ), aProjectFile );
        return false;
    }

    if( projects.empty() )
    {
        WriteLocalLink( aTargetDir, aProjectName, aServer, aProjectId );
        SeedSyncBases( aTargetDir, aProjectName );
        EnsureLibraryFolders( aTargetDir );
        return true;
    }

    // Link every board at the directory where the editors will find it. Each keeps its
    // own merge bases. Opening a sibling later reuses these files, including local edits.
    for( const wxString& path : projects )
    {
        wxString   full = localArchiveFile( aTargetDir, path );
        wxFileName pro( full );

        if( !LinkBoard( full, aServer, aProjectId, path, projects ) )
        {
            aError = wxString::Format( _( "Could not link '%s' to the online project." ), path );
            return false;
        }

        SeedSyncBases( pro.GetPath(), pro.GetName() );
        EnsureLibraryFolders( pro.GetPath() );

        if( path == aProjectFile || ( aProjectFile.empty() && aProFile.empty() ) )
            aProFile = full;
    }

    return true;
}
