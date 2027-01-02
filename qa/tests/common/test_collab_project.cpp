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

#include <boost/test/unit_test.hpp>

#include <map>

#include <collab/collab_outbox.h>
#include <collab/collab_project.h>
#include <nlohmann/json.hpp>
#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/utils.h>

namespace
{

/// A scratch directory tree removed on destruction.
struct SCRATCH_DIR
{
    SCRATCH_DIR( const wxString& aTag )
    {
        wxFileName dir( wxFileName::GetTempDir(), wxEmptyString );
        dir.AppendDir( wxString::Format( wxS( "kicad-collab-qa-%s-%ld" ), aTag,
                                         (long) wxGetProcessId() ) );
        path = dir.GetPath();
        wxFileName::Mkdir( path, wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );
    }

    ~SCRATCH_DIR() { wxFileName::Rmdir( path, wxPATH_RMDIR_RECURSIVE ); }

    wxString path;
};

/// Lay out a fake local copy: <root>/<name>/<name>.kicad_pro plus the
/// .collab/link.json binding it to aProjectId.
wxString makeLocalCopy( const wxString& aRoot, const wxString& aName,
                        const wxString& aProjectId )
{
    wxFileName dir( aRoot, wxEmptyString );
    dir.AppendDir( aName );
    wxFileName::Mkdir( dir.GetPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

    wxFileName pro( dir.GetPath(), aName + wxS( ".kicad_pro" ) );

    wxFFile out( pro.GetFullPath(), wxS( "w" ) );
    out.Write( wxS( "{}" ) );
    out.Close();

    COLLAB_PROJECT::WriteLocalLink( dir.GetPath(), aName, wxS( "http://server.test" ),
                                    aProjectId );

    return pro.GetFullPath();
}

} // namespace


BOOST_AUTO_TEST_SUITE( CollabProjectRegistry )


BOOST_AUTO_TEST_CASE( RoundTrip )
{
    SCRATCH_DIR registry( wxS( "reg" ) );
    SCRATCH_DIR projects( wxS( "proj" ) );

    wxString pro = makeLocalCopy( projects.path, wxS( "Widget" ), wxS( "proj-1" ) );

    BOOST_CHECK( COLLAB_PROJECT::FindLocalCopyIn( registry.path, wxS( "proj-1" ) ).IsEmpty() );

    COLLAB_PROJECT::RecordLocalCopyIn( registry.path, wxS( "proj-1" ), pro );

    BOOST_CHECK_EQUAL( COLLAB_PROJECT::FindLocalCopyIn( registry.path, wxS( "proj-1" ) ), pro );

    // A second project records alongside without clobbering the first.
    wxString pro2 = makeLocalCopy( projects.path, wxS( "Gadget" ), wxS( "proj-2" ) );
    COLLAB_PROJECT::RecordLocalCopyIn( registry.path, wxS( "proj-2" ), pro2 );

    BOOST_CHECK_EQUAL( COLLAB_PROJECT::FindLocalCopyIn( registry.path, wxS( "proj-1" ) ), pro );
    BOOST_CHECK_EQUAL( COLLAB_PROJECT::FindLocalCopyIn( registry.path, wxS( "proj-2" ) ), pro2 );
}


BOOST_AUTO_TEST_CASE( GoneOrRepurposedCopiesAreNotReused )
{
    SCRATCH_DIR registry( wxS( "reg" ) );
    SCRATCH_DIR projects( wxS( "proj" ) );

    // Recorded but deleted from disk.
    wxString pro = makeLocalCopy( projects.path, wxS( "Widget" ), wxS( "proj-1" ) );
    COLLAB_PROJECT::RecordLocalCopyIn( registry.path, wxS( "proj-1" ), pro );
    wxRemoveFile( pro );

    BOOST_CHECK( COLLAB_PROJECT::FindLocalCopyIn( registry.path, wxS( "proj-1" ) ).IsEmpty() );

    // Recorded, still on disk, but the directory is now linked to a different
    // project: must not be silently reused.
    wxString pro2 = makeLocalCopy( projects.path, wxS( "Gadget" ), wxS( "proj-other" ) );
    COLLAB_PROJECT::RecordLocalCopyIn( registry.path, wxS( "proj-2" ), pro2 );

    BOOST_CHECK( COLLAB_PROJECT::FindLocalCopyIn( registry.path, wxS( "proj-2" ) ).IsEmpty() );
}


BOOST_AUTO_TEST_CASE( ARenamedProjectFileKeepsItsLink )
{
    SCRATCH_DIR projects( wxS( "rename" ) );

    wxString   pro = makeLocalCopy( projects.path, wxS( "Widget" ), wxS( "proj-1" ) );
    wxFileName dir( pro );
    wxString   server;

    // The project file takes a new name; the link was written under the old one.
    COLLAB_PROJECT::SeedSyncBases( dir.GetPath(), "Widget" );
    wxRenameFile( pro, wxFileName( dir.GetPath(), wxS( "Gizmo.kicad_pro" ) ).GetFullPath() );

    BOOST_CHECK_EQUAL( COLLAB_PROJECT::ReadLocalLink( dir.GetPath(), wxS( "Gizmo" ), server ),
                       wxString( wxS( "proj-1" ) ) );
    BOOST_CHECK_EQUAL( server, wxString( wxS( "http://server.test" ) ) );
    BOOST_CHECK( !wxFileName::DirExists( dir.GetPath() + wxFileName::GetPathSeparator()
                                         + wxS( "Widget.collab" ) ) );

    // A second project file in the same folder is its own project: it does not take
    // the link of the one beside it.
    wxFFile other( wxFileName( dir.GetPath(), wxS( "Other.kicad_pro" ) ).GetFullPath(),
                   wxS( "w" ) );
    other.Write( wxS( "{}" ) );
    other.Close();

    BOOST_CHECK( COLLAB_PROJECT::ReadLocalLink( dir.GetPath(), wxS( "Other" ), server ).IsEmpty() );
    BOOST_CHECK_EQUAL( COLLAB_PROJECT::ReadLocalLink( dir.GetPath(), wxS( "Gizmo" ), server ),
                       wxString( wxS( "proj-1" ) ) );
}


BOOST_AUTO_TEST_CASE( OrphanedSyncFoldersRequireAnUnambiguousSavedProject )
{
    using namespace COLLAB_PROJECT;
    SCRATCH_DIR projects( wxS( "sync-orphan" ) );
    wxString    pro = makeLocalCopy( projects.path, "Widget", "proj-1" );
    wxString    dir = wxFileName( pro ).GetPath();
    wxString    server;
    wxString    other = wxFileName( dir, "Other.kicad_pro" ).GetFullPath();
    BOOST_REQUIRE( wxRenameFile( pro, other ) );
    BOOST_CHECK( ReadLocalLink( dir, "Other", server ).empty() );

    WriteSyncBase( dir, "Widget", "Widget.kicad_pro", "different" );
    BOOST_CHECK( ReadLocalLink( dir, "Other", server ).empty() );

    WriteSyncBase( dir, "Widget", "Widget.kicad_pro", "{}" );
    wxFFile copy( wxFileName( dir, "Copy.kicad_pro" ).GetFullPath(), wxS( "w" ) );
    BOOST_REQUIRE( copy.Write( wxS( "{}" ) ) && copy.Close() );
    BOOST_CHECK( ReadLocalLink( dir, "Other", server ).empty() );
    BOOST_CHECK( ReadLocalLink( dir, "Copy", server ).empty() );
    BOOST_CHECK_EQUAL( ReadLocalLink( dir, "Widget", server ), wxString( "proj-1" ) );
}


// A folder linked before the server moved to junctioneda.com names the old host.  It is the
// same server, so the link reads as the current one and the editors still join on open.
BOOST_AUTO_TEST_CASE( AnOldServerHostReadsAsTheCurrentOne )
{
    SCRATCH_DIR projects( wxS( "oldhost" ) );

    wxString   pro = makeLocalCopy( projects.path, wxS( "Widget" ), wxS( "proj-1" ) );
    wxFileName dir( pro );
    wxString   server;

    COLLAB_PROJECT::WriteLocalLink( dir.GetPath(), wxS( "Widget" ),
                                    wxS( "https://kicad.notaroomba.dev/" ), wxS( "proj-1" ) );

    BOOST_CHECK_EQUAL( COLLAB_PROJECT::ReadLocalLink( dir.GetPath(), wxS( "Widget" ), server ),
                       wxString( wxS( "proj-1" ) ) );
    BOOST_CHECK_EQUAL( server, wxString( wxS( "https://junctioneda.com" ) ) );
}


BOOST_AUTO_TEST_CASE( FilesRenamedInTheFolderAreFoundAsRenames )
{
    SCRATCH_DIR projects( wxS( "renames" ) );

    wxString   pro = makeLocalCopy( projects.path, wxS( "kb" ), wxS( "proj-1" ) );
    wxString   dir = wxFileName( pro ).GetPath();
    wxFileName::Mkdir( dir + wxS( "/sheets" ), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

    auto put = [&]( const wxString& aRel, const wxString& aText )
               {
                   wxFFile out( dir + wxS( "/" ) + aRel, wxS( "w" ) );
                   out.Write( aText );
                   out.Close();
               };

    put( wxS( "kb.kicad_pcb" ), wxS( "(pcb 1)" ) );
    put( wxS( "kb.kicad_sch" ), wxS( "(sch root)" ) );
    put( wxS( "sheets/psu.kicad_sch" ), wxS( "(sch psu)" ) );
    put( wxS( "sheets/usb.kicad_sch" ), wxS( "(sch usb)" ) );
    COLLAB_PROJECT::SeedSyncBases( dir, wxS( "kb" ) );

    nlohmann::json docs = nlohmann::json::parse( R"([
        { "path": "kb.kicad_pro" }, { "path": "kb.kicad_pcb" }, { "path": "kb.kicad_sch" },
        { "path": "sheets/psu.kicad_sch" }, { "path": "sheets/usb.kicad_sch" },
        { "path": "online-only.kicad_sch" }, { "path": "../lib/x.kicad_sym" } ])" );

    BOOST_CHECK( COLLAB_PROJECT::FindLocalRenames( dir, wxS( "kb" ), docs ).empty() );

    // A sheet added online that this copy never had, and a sheet created here: two
    // different files, not one renamed.
    put( wxS( "new-local.kicad_sch" ), wxS( "(sch new)" ) );
    BOOST_CHECK( COLLAB_PROJECT::FindLocalRenames( dir, wxS( "kb" ), docs ).empty() );

    wxRenameFile( dir + wxS( "/kb.kicad_pro" ), dir + wxS( "/main.kicad_pro" ) );
    wxRenameFile( dir + wxS( "/kb.kicad_pcb" ), dir + wxS( "/main.kicad_pcb" ) );
    wxRenameFile( dir + wxS( "/kb.kicad_sch" ), dir + wxS( "/main.kicad_sch" ) );
    wxRenameFile( dir + wxS( "/sheets/psu.kicad_sch" ), dir + wxS( "/sheets/power.kicad_sch" ) );
    wxRenameFile( dir + wxS( "/sheets/usb.kicad_sch" ), dir + wxS( "/sheets/usb-c.kicad_sch" ) );
    put( wxS( "main.kicad_pcb" ), wxS( "(pcb 1 edited)" ) ); // renamed, then edited

    std::map<wxString, wxString> found;

    for( const auto& [from, to] : COLLAB_PROJECT::FindLocalRenames( dir, wxS( "main" ), docs ) )
        found[from] = to;

    BOOST_CHECK_EQUAL( found.size(), 4 );
    BOOST_CHECK_EQUAL( found[wxS( "kb.kicad_pro" )], wxString( wxS( "main.kicad_pro" ) ) );
    // Editing changed the only candidate. A missing file alone is not proof of identity.
    BOOST_CHECK( found.count( wxS( "kb.kicad_pcb" ) ) == 0 );
    BOOST_CHECK_EQUAL( found[wxS( "kb.kicad_sch" )], wxString( wxS( "main.kicad_sch" ) ) );
    BOOST_CHECK_EQUAL( found[wxS( "sheets/psu.kicad_sch" )],
                       wxString( wxS( "sheets/power.kicad_sch" ) ) );
    BOOST_CHECK_EQUAL( found[wxS( "sheets/usb.kicad_sch" )],
                       wxString( wxS( "sheets/usb-c.kicad_sch" ) ) );
}


BOOST_AUTO_TEST_CASE( MultipleBoardsHaveDistinctPathsAndLabels )
{
    using namespace COLLAB_PROJECT;

    auto listing = nlohmann::json::parse( R"({
        "projectFiles": [
            "Carrier Telemetry/Carrier Telemetry.kicad_pro", "cookie.kicad_pro",
            "Module Driver/Module Driver.kicad_pro", "a/deeper/module.kicad_pro",
            "b/deeper/module.kicad_pro", "b/deeper/module.kicad_pro",
            "../bad.kicad_pro", "/absolute.kicad_pro", "bad.collab/base/old.kicad_pro",
            "broken//file.kicad_pro", "wrong.kicad_sch", 42
        ] })" );
    auto files = ProjectFiles( listing );

    BOOST_REQUIRE_EQUAL( files.size(), 5 );
    BOOST_CHECK_EQUAL( files.front(), wxString( "cookie.kicad_pro" ) );
    BOOST_CHECK_EQUAL( BoardLabel( files[0], files ), wxString( "cookie" ) );
    BOOST_CHECK_EQUAL( BoardLabel( files[1], files ), wxString( "Carrier Telemetry" ) );
    BOOST_CHECK_EQUAL( BoardLabel( files[2], files ), wxString( "Module Driver" ) );
    BOOST_CHECK_EQUAL( BoardLabel( files[3], files ), wxString( "a/deeper/module" ) );
    BOOST_CHECK_EQUAL( BoardLabel( files[4], files ), wxString( "b/deeper/module" ) );

    auto full = nlohmann::json::parse( R"({ "docs": [
        { "path": "a.kicad_pro" }, { "path": "a/a.kicad_pro" }, { "path": "a.kicad_sch" }
    ] })" );
    files = ProjectFiles( full );
    BOOST_REQUIRE_EQUAL( files.size(), 2 );
    BOOST_CHECK_EQUAL( BoardLabel( files[1], files ), wxString( "a/a" ) );
}


BOOST_AUTO_TEST_CASE( ExistingSingleBoardPreservesLocalRename )
{
    using namespace COLLAB_PROJECT;
    SCRATCH_DIR projects( wxS( "one" ) );
    wxString    pro = makeLocalCopy( projects.path, wxS( "new" ), wxS( "one" ) );
    std::vector<wxString> files{ wxS( "original.kicad_pro" ) };

    BOOST_CHECK_EQUAL( BoardCopy( pro, files.front(), files ), pro );
    BOOST_CHECK( LinkBoard( pro, "http://server.test", "one", files.front(), files ) );
    BOOST_CHECK_EQUAL( BoardCopy( pro, files.front(), files ), pro );
}


BOOST_AUTO_TEST_CASE( MultiBoardLinksAreScopedAcrossReopensAndRenames )
{
    using namespace COLLAB_PROJECT;
    SCRATCH_DIR projects( wxS( "multiple" ) );
    wxString    server = wxS( "http://server.test" );
    wxString    id = wxS( "multi" );
    wxString    rootPro = makeLocalCopy( projects.path, wxS( "top" ), id );
    wxString    root = wxFileName( rootPro ).GetPath();
    wxString    deep = wxS( "boards/rev B/module.kicad_pro" );
    wxString    other = wxS( "boards/rev C/module.kicad_pro" );
    std::vector<wxString> files{ wxS( "top.kicad_pro" ), deep, other };

    auto put = [&]( const wxString& aRel, const wxString& aText )
               {
                   wxFileName f( root + wxFileName::GetPathSeparator()
                                 + wxFileName( aRel, wxPATH_UNIX ).GetFullPath() );

                   if( !f.DirExists() )
                       BOOST_REQUIRE( f.Mkdir( wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) );

                   wxFFile out( f.GetFullPath(), wxS( "w" ) );
                   BOOST_REQUIRE( out.Write( aText ) && out.Close() );
                   return f.GetFullPath();
               };

    put( "top.kicad_pcb", "top" );
    wxString selected = put( deep, "{}" );
    wxString sibling = put( other, "{}" );
    wxString dir = wxFileName( selected ).GetPath();
    wxString board = put( "boards/rev B/module.kicad_pcb", "rev B" );
    put( "boards/rev C/module.kicad_pcb", "rev C" );
    put( "boards/rev B/sheets/power.kicad_sch", "power" );

    // Old downloads only linked one .kicad_pro. Resolve another from it, even when
    // the first one the archive supplied was nested and had a non-unique basename.
    BOOST_CHECK_EQUAL( BoardCopy( rootPro, deep, files ), selected );
    WriteLocalLink( dir, "module", server, id );
    BOOST_CHECK_EQUAL( BoardCopy( selected, other, files ), sibling );
    BOOST_CHECK_EQUAL( BoardCopy( selected, "top.kicad_pro", files ), rootPro );

    BOOST_REQUIRE( LinkBoard( rootPro, server, id, "top.kicad_pro", files ) );
    BOOST_REQUIRE( LinkBoard( selected, server, id, deep, files ) );
    BOOST_CHECK( !LinkBoard( selected, server, "different", deep, files ) );
    BOOST_CHECK( !LinkBoard( selected, server, id, other, files ) );
    WriteLocalLink( dir, "module", server, id );
    BOOST_CHECK_EQUAL( RemoteDirectory( dir, "module" ), wxString( "boards/rev B" ) );
    BOOST_CHECK( RemoteDirectory( root, "top" ).empty() );
    BOOST_CHECK_EQUAL( RemotePath( root, "top", "top.kicad_pcb" ), wxString( "top.kicad_pcb" ) );
    BOOST_CHECK_EQUAL( RemotePath( dir, "module", "sheets/power.kicad_sch" ),
                       wxString( "boards/rev B/sheets/power.kicad_sch" ) );
    BOOST_CHECK_EQUAL( LocalPath( dir, "module", "boards/rev B/module.kicad_pcb" ),
                       wxString( "module.kicad_pcb" ) );
    BOOST_CHECK( LocalPath( root, "top", deep ).empty() );
    BOOST_CHECK( LocalPath( dir, "module", "boards/rev C/module.kicad_pcb" ).empty() );
    BOOST_CHECK( LocalPath( dir, "module", "boards/rev B2/module.kicad_pcb" ).empty() );
    BOOST_CHECK( RemotePath( root, "top", "boards/rev B/module.kicad_pcb" ).empty() );
    BOOST_CHECK( RemotePath( dir, "module", "../rev C/module.kicad_pcb" ).empty() );

    SeedSyncBases( root, "top" );
    SeedSyncBases( dir, "module" );
    BOOST_CHECK_EQUAL( ReadSyncBase( root, "top", "top.kicad_pcb" ), "top" );
    BOOST_CHECK( ReadSyncBase( root, "top", "boards/rev B/module.kicad_pcb" ).empty() );
    BOOST_CHECK_EQUAL( ReadSyncBase( dir, "module", "module.kicad_pcb" ), "rev B" );

    auto docs = nlohmann::json::parse( R"([
        {"path":"top.kicad_pcb"}, {"path":"boards/rev B/module.kicad_pcb"},
        {"path":"boards/rev C/module.kicad_pcb"}, {"path":"boards/rev B/sheets/power.kicad_sch"}
    ])" );
    BOOST_REQUIRE( wxRenameFile( board, wxFileName( dir, "renamed.kicad_pcb" ).GetFullPath() ) );
    auto renames = FindLocalRenames( dir, "module", docs );
    BOOST_REQUIRE_EQUAL( renames.size(), 1 );
    BOOST_CHECK_EQUAL( renames[0].first, wxString( "boards/rev B/module.kicad_pcb" ) );
    BOOST_CHECK_EQUAL( renames[0].second, wxString( "boards/rev B/renamed.kicad_pcb" ) );
    BOOST_CHECK( FindLocalRenames( root, "top", docs ).empty() );

    // The nested project itself follows the board. The adopted .collab directory can
    // still name the old file when a fresh online listing arrives.
    wxString renamed = wxFileName( dir, "renamed.kicad_pro" ).GetFullPath();
    wxString remote = wxS( "boards/rev B/renamed.kicad_pro" );
    BOOST_REQUIRE( wxRenameFile( selected, renamed ) );
    docs[1]["path"] = "boards/rev B/renamed.kicad_pcb";
    docs.push_back( { { "path", "boards/rev B/module.kicad_pro" } } );
    renames = FindLocalRenames( dir, "renamed", docs );
    BOOST_REQUIRE_EQUAL( renames.size(), 1 );
    BOOST_CHECK_EQUAL( renames[0].first, deep );
    BOOST_CHECK_EQUAL( renames[0].second, remote );
    BOOST_CHECK_EQUAL( RemoteDirectory( dir, "renamed" ), wxString( "boards/rev B" ) );
    BOOST_CHECK( BoardCopy( renamed, deep, files ).empty() );
    files[1] = remote;
    BOOST_CHECK_EQUAL( BoardCopy( renamed, remote, files ), renamed );
    BOOST_CHECK_EQUAL( BoardCopy( renamed, other, files ), sibling );
    BOOST_REQUIRE( LinkBoard( renamed, server, id, remote, files ) );
    RecordLocalCopyIn( projects.path, id, renamed );
    BOOST_CHECK_EQUAL( FindLocalCopyIn( projects.path, id ), renamed );
    BOOST_CHECK_EQUAL( ReadSyncBase( dir, "renamed", "module.kicad_pcb" ), "rev B" );
}


BOOST_AUTO_TEST_CASE( AsyncRepliesRespectTheOriginalBoardAndAccountLink )
{
    using namespace COLLAB_PROJECT;
    SCRATCH_DIR projects( wxS( "sync-context" ) );
    wxString    file = makeLocalCopy( projects.path, "board", "id" );
    wxString    other = makeLocalCopy( projects.path, "other", "id" );
    wxFileName  pro( file );

    LINK_SNAPSHOT original( file );
    BOOST_CHECK( original.Matches( file ) );
    BOOST_CHECK( !original.Matches( other ) );
    BOOST_REQUIRE( LinkBoard( file, "http://server.test", "id", "board.kicad_pro",
                              { "board.kicad_pro", "other/other.kicad_pro" } ) );
    BOOST_CHECK( !original.Matches( file ) );

    LINK_SNAPSHOT scoped( file );
    BOOST_CHECK( scoped.Matches( file ) );
    WriteLocalLink( pro.GetPath(), pro.GetName(), "http://server.test", "different" );
    BOOST_CHECK( !scoped.Matches( file ) );
    BOOST_CHECK( !original.Matches( file ) );
    WriteLocalLink( pro.GetPath(), pro.GetName(), "http://elsewhere.test", "id" );
    BOOST_CHECK( !original.Matches( file ) );
}


BOOST_AUTO_TEST_CASE( LegacyRejoinAndPublishIsolateSameNamedSheets )
{
    using namespace COLLAB_PROJECT;
    SCRATCH_DIR projects( wxS( "sync-boards" ) );
    wxString    server = "http://server.test";
    wxString    root = wxFileName( projects.path, "cookie (2)" ).GetFullPath();
    wxString    nested = wxFileName( root, "MainController" ).GetFullPath();
    BOOST_REQUIRE( wxFileName::Mkdir( nested, wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) );

    auto put = []( const wxString& aDir, const wxString& aName, const wxString& aText )
               {
                   wxString path = wxFileName( aDir, aName ).GetFullPath();
                   wxFFile  out( path, wxS( "w" ) );
                   BOOST_REQUIRE( out.Write( aText ) && out.Close() );
                   return path;
               };

    wxString top = put( root, "Carrier Telemetry.kicad_pro", "{}" );
    wxString child = put( nested, "MainController.kicad_pro", "{}" );
    put( root, "cookie.kicad_sch", "root" );
    put( root, "cookie.kicad_pcb", "board" );
    put( root, "power.kicad_sch", "root power" );
    put( nested, "power.kicad_sch", "nested power" );

    auto project = nlohmann::json::parse( R"({
        "projectId": "boards", "docs": [
            {"path":"Carrier Telemetry.kicad_pro"}, {"path":"cookie.kicad_sch"},
            {"path":"cookie.kicad_pcb"}, {"path":"power.kicad_sch"},
            {"path":"MainController/MainController.kicad_pro"},
            {"path":"MainController/power.kicad_sch"}
        ] })" );

    BOOST_REQUIRE( BindProject( top, server, project, LINK_REASON::PUBLISH ) );
    BOOST_CHECK( !BindProject( top, server, project, LINK_REASON::PUBLISH ) );
    BOOST_CHECK( BindProject( top, server, project, LINK_REASON::REJOIN ) );
    auto scope = BoardScope( root, "Carrier Telemetry" );
    BOOST_CHECK_EQUAL( scope.file, wxString( "Carrier Telemetry.kicad_pro" ) );
    BOOST_CHECK_EQUAL( scope.Local( "cookie.kicad_sch" ), wxString( "cookie.kicad_sch" ) );
    BOOST_CHECK_EQUAL( scope.Local( "power.kicad_sch" ), wxString( "power.kicad_sch" ) );
    BOOST_CHECK( scope.Local( "MainController/power.kicad_sch" ).empty() );

    BOOST_CHECK( !BindProject( child, server, project, LINK_REASON::REJOIN ) );
    WriteLocalLink( nested, "MainController", server, "boards" );
    BOOST_REQUIRE( BindProject( child, server, project, LINK_REASON::REJOIN ) );
    scope = BoardScope( nested, "MainController" );
    BOOST_CHECK_EQUAL( scope.Local( "MainController/power.kicad_sch" ), wxString( "power.kicad_sch" ) );
    BOOST_CHECK( scope.Local( "power.kicad_sch" ).empty() );
    BOOST_CHECK( scope.Local( "cookie.kicad_sch" ).empty() );
    BOOST_CHECK( !BindProject( child, "http://other.test", project, LINK_REASON::REJOIN ) );

    // A same-named sheet wrongly placed at the archive root is never moved to a
    // nested board merely because the latter now has one on disk.
    project["docs"].erase( 5 );
    BOOST_CHECK( FindLocalRenames( nested, "MainController", project["docs"] ).empty() );
    BOOST_CHECK( FindLocalRenames( root, "Carrier Telemetry", project["docs"] ).empty() );

    wxString ambiguous = makeLocalCopy( projects.path, "ambiguous", "boards" );
    project["docs"].push_back( { { "path", "ambiguous.kicad_pro" } } );
    project["docs"].push_back( { { "path", "ambiguous/ambiguous.kicad_pro" } } );
    BOOST_CHECK( !BindProject( ambiguous, server, project, LINK_REASON::REJOIN ) );
    BOOST_CHECK( !BindProject( ambiguous, server, project, LINK_REASON::JOIN ) );
    BOOST_CHECK( LINK_SNAPSHOT( ambiguous ).projectFile.empty() );
}


BOOST_AUTO_TEST_CASE( RenameRequiresOneUniqueSavedBase )
{
    using namespace COLLAB_PROJECT;
    SCRATCH_DIR projects( wxS( "sync-ambiguous" ) );
    wxString    file = makeLocalCopy( projects.path, "board", "id" );
    wxString    dir = wxFileName( file ).GetPath();
    auto docs = nlohmann::json::parse( R"([{"path":"a.kicad_sch"},{"path":"b.kicad_sch"}])" );

    WriteSyncBase( dir, "board", "a.kicad_sch", "identical" );
    WriteSyncBase( dir, "board", "b.kicad_sch", "identical" );
    wxFFile out( wxFileName( dir, "new.kicad_sch" ).GetFullPath(), wxS( "w" ) );
    BOOST_REQUIRE( out.Write( wxS( "identical" ) ) && out.Close() );
    BOOST_CHECK( FindLocalRenames( dir, "board", docs ).empty() );
    docs.erase( 1 );
    BOOST_CHECK_EQUAL( FindLocalRenames( dir, "board", docs ).size(), 1 );
    WriteSyncBase( dir, "board", "a.kicad_sch", "different" );
    BOOST_CHECK( FindLocalRenames( dir, "board", docs ).empty() );
}


BOOST_AUTO_TEST_CASE( CorruptRegistryRecovers )
{
    SCRATCH_DIR registry( wxS( "reg" ) );
    SCRATCH_DIR projects( wxS( "proj" ) );

    {
        wxFFile out( wxFileName( registry.path, wxS( "collab-local-copies.json" ) )
                             .GetFullPath(),
                     wxS( "w" ) );
        out.Write( wxS( "not json {{{" ) );
    }

    BOOST_CHECK( COLLAB_PROJECT::FindLocalCopyIn( registry.path, wxS( "proj-1" ) ).IsEmpty() );

    wxString pro = makeLocalCopy( projects.path, wxS( "Widget" ), wxS( "proj-1" ) );
    COLLAB_PROJECT::RecordLocalCopyIn( registry.path, wxS( "proj-1" ), pro );

    BOOST_CHECK_EQUAL( COLLAB_PROJECT::FindLocalCopyIn( registry.path, wxS( "proj-1" ) ), pro );
}


BOOST_AUTO_TEST_SUITE_END()


// ---- Working without a connection -----------------------------------------------------------

BOOST_AUTO_TEST_SUITE( CollabOffline )


// A copy opened with no server in reach starts its session from what the server said about
// the project last time.  Only what a session needs is kept, and only for the project the
// folder is linked to.
BOOST_AUTO_TEST_CASE( CachedProjectStartsASessionWithoutTheServer )
{
    SCRATCH_DIR projects( wxS( "cached" ) );

    wxFileName pro( makeLocalCopy( projects.path, wxS( "Widget" ), wxS( "proj-1" ) ) );

    BOOST_CHECK( !COLLAB_PROJECT::ReadCachedProject( pro.GetPath(), wxS( "Widget" ),
                                                     wxS( "proj-1" ) ) );

    const nlohmann::json fromServer = {
        { "projectId", "proj-1" },
        { "name", "Widget" },
        { "ownerId", 7 },
        { "role", "owner" },
        { "members", { { { "email", "someone@example.test" } } } },
        { "docs",
          { { { "docId", "d-sch" }, { "path", "Widget.kicad_sch" }, { "docType", "kicad_sch" } },
            { { "docId", "d-pcb" }, { "path", "Widget.kicad_pcb" }, { "docType", "kicad_pcb" } } } },
    };

    COLLAB_PROJECT::WriteCachedProject( pro.GetPath(), wxS( "Widget" ), fromServer );

    std::optional<nlohmann::json> cached =
            COLLAB_PROJECT::ReadCachedProject( pro.GetPath(), wxS( "Widget" ), wxS( "proj-1" ) );

    BOOST_REQUIRE( cached );
    BOOST_CHECK_EQUAL( cached->value( "ownerId", 0 ), 7 );
    BOOST_REQUIRE_EQUAL( ( *cached )[ "docs" ].size(), 2 );
    BOOST_CHECK_EQUAL( ( *cached )[ "docs" ][ 1 ].value( "docId", "" ), "d-pcb" );
    BOOST_CHECK_EQUAL( ( *cached )[ "docs" ][ 1 ].value( "path", "" ), "Widget.kicad_pcb" );

    // Who else is on the project is the server's business, not this folder's.
    BOOST_CHECK( !cached->contains( "members" ) );

    // The folder was linked to another project since: the old description is not its.
    BOOST_CHECK( !COLLAB_PROJECT::ReadCachedProject( pro.GetPath(), wxS( "Widget" ),
                                                     wxS( "proj-2" ) ) );

    // A folder that is not a linked copy gets no file.
    SCRATCH_DIR plain( wxS( "plain" ) );
    COLLAB_PROJECT::WriteCachedProject( plain.path, wxS( "Widget" ), fromServer );
    BOOST_CHECK( !wxFileName::DirExists( plain.path + wxS( "/Widget.collab" ) ) );

    // Making the copy local again forgets it.
    COLLAB_PROJECT::UnlinkLocalProject( pro.GetPath(), wxS( "Widget" ) );
    BOOST_CHECK( !COLLAB_PROJECT::ReadCachedProject( pro.GetPath(), wxS( "Widget" ),
                                                     wxS( "proj-1" ) ) );
}


static nlohmann::json change( const char* aId, const char* aKind = "MODIFIED" )
{
    return { { "id", aId }, { "kind", aKind } };
}


// Edits made while the connection is down go out in the order they were made.  The old
// replay walked a map keyed by "<client>:<n>", so the tenth edit of an item went out
// before the ninth and the ninth is what everyone else ended up with.
BOOST_AUTO_TEST_CASE( OfflineEditsReplayInTheOrderTheyWereMade )
{
    COLLAB_OUTBOX outbox;

    for( int n = 1; n <= 12; ++n )
    {
        outbox.Push( wxS( "doc" ), wxString::Format( wxS( "c:%d" ), n ),
                     nlohmann::json::array( { change( "item" ) } ) );
    }

    std::vector<wxString> wire;

    outbox.Pump( [&]( const COLLAB_OUTBOX::OP& aOp )
                 {
                     wire.push_back( aOp.clientOpId );
                     return true;
                 } );

    BOOST_REQUIRE_EQUAL( wire.size(), 12 );

    for( int n = 1; n <= 12; ++n )
        BOOST_CHECK_EQUAL( wire[n - 1], wxString::Format( wxS( "c:%d" ), n ) );
}


// A long spell offline is not dumped on the socket in one go: a window of ops is in flight
// and each acknowledgement lets the next one out.  Losing the connection puts everything
// unacknowledged back in line, still in order.
BOOST_AUTO_TEST_CASE( ReplayIsWindowedAndSurvivesAnotherDrop )
{
    COLLAB_OUTBOX outbox;
    const int     total = static_cast<int>( COLLAB_OUTBOX::WINDOW ) + 20;

    for( int n = 1; n <= total; ++n )
    {
        outbox.Push( wxS( "doc" ), wxString::Format( wxS( "c:%d" ), n ),
                     nlohmann::json::array( { change( "item" ) } ) );
    }

    std::vector<wxString> wire;
    auto send = [&]( const COLLAB_OUTBOX::OP& aOp )
    {
        wire.push_back( aOp.clientOpId );
        return true;
    };

    BOOST_CHECK_EQUAL( outbox.Pump( send ), COLLAB_OUTBOX::WINDOW );
    BOOST_CHECK_EQUAL( outbox.Pump( send ), 0 );            // the window is full
    BOOST_CHECK_EQUAL( outbox.UnsentCount(), 20 );

    COLLAB_OUTBOX::OP acked;
    BOOST_CHECK( outbox.Ack( wxS( "c:1" ), &acked ) );
    BOOST_CHECK_EQUAL( acked.clientOpId, wxString( wxS( "c:1" ) ) );
    BOOST_CHECK( !outbox.Ack( wxS( "c:1" ) ) );              // only once
    BOOST_CHECK_EQUAL( outbox.Pump( send ), 1 );
    BOOST_CHECK_EQUAL( wire.back(),
                       wxString::Format( wxS( "c:%d" ), (int) COLLAB_OUTBOX::WINDOW + 1 ) );

    // The connection goes with a window in flight and comes back.
    outbox.MarkAllUnsent();
    wire.clear();

    BOOST_CHECK_EQUAL( outbox.Pump( send ), COLLAB_OUTBOX::WINDOW );
    BOOST_CHECK_EQUAL( wire.front(), wxString( wxS( "c:2" ) ) );         // oldest unacknowledged first
    BOOST_CHECK_EQUAL( outbox.Size(), total - 1 );
}


// Nothing of a document goes out before its catch-up is in, and an op that is held back
// holds back the later ops of its document -- but not those of another.
BOOST_AUTO_TEST_CASE( AHeldDocumentKeepsItsOrderAndBlocksNoOther )
{
    COLLAB_OUTBOX outbox;

    outbox.Push( wxS( "root" ), wxS( "c:1" ), nlohmann::json::array( { change( "a" ) } ) );
    outbox.Push( wxS( "sub" ), wxS( "c:2" ), nlohmann::json::array( { change( "b" ) } ) );
    outbox.Push( wxS( "root" ), wxS( "c:3" ), nlohmann::json::array( { change( "a" ) } ) );
    outbox.Push( wxS( "sub" ), wxS( "c:4" ), nlohmann::json::array( { change( "b" ) } ) );

    std::vector<wxString> wire;
    int                   asked = 0;

    outbox.Pump( [&]( const COLLAB_OUTBOX::OP& aOp )
                 {
                     asked++;

                     if( aOp.docId == wxS( "root" ) )
                         return false;      // not caught up yet

                     wire.push_back( aOp.clientOpId );
                     return true;
                 } );

    BOOST_CHECK_EQUAL( asked, 3 );           // c:3 was not even offered
    BOOST_REQUIRE_EQUAL( wire.size(), 2 );
    BOOST_CHECK_EQUAL( wire[0], wxString( wxS( "c:2" ) ) );
    BOOST_CHECK_EQUAL( wire[1], wxString( wxS( "c:4" ) ) );

    BOOST_CHECK_EQUAL( outbox.Count( wxS( "root" ) ), 2 );
    BOOST_CHECK_EQUAL( outbox.TouchedIds( wxS( "root" ) ).count( "a" ), 1 );
    BOOST_CHECK_EQUAL( outbox.TouchedIds( wxS( "root" ) ).count( "b" ), 0 );

    // A snapshot catch-up folds what is not on the wire into its merge instead.
    std::vector<COLLAB_OUTBOX::OP> folded = outbox.TakeUnsent( wxS( "root" ) );

    BOOST_REQUIRE_EQUAL( folded.size(), 2 );
    BOOST_CHECK_EQUAL( folded[0].clientOpId, wxString( wxS( "c:1" ) ) );
    BOOST_CHECK_EQUAL( outbox.Count( wxS( "root" ) ), 0 );
    BOOST_CHECK_EQUAL( outbox.Count( wxS( "sub" ) ), 2 );    // on the wire: stays

    outbox.Clear( wxS( "sub" ) );
    BOOST_CHECK( outbox.Empty() );
}


// A refill ships whole zones, megabytes on a dense board.  Refilling five times offline
// must not queue five copies: only the last fill of a zone matters.  Everything else in
// those ops stays, and a fill already on the wire is left alone.
BOOST_AUTO_TEST_CASE( OnlyTheLastOfflineRefillOfAZoneIsKept )
{
    COLLAB_OUTBOX outbox;

    auto fill = []( const char* aId, const char* aSexpr )
    {
        return nlohmann::json{ { "id", aId }, { "kind", "MODIFIED" }, { "zoneFill", true },
                               { "sexpr", aSexpr } };
    };

    outbox.Push( wxS( "doc" ), wxS( "c:1" ),
                 nlohmann::json::array( { fill( "z1", "fill-1" ), fill( "z2", "fill-1" ) } ) );
    outbox.Push( wxS( "doc" ), wxS( "c:2" ),
                 nlohmann::json::array( { change( "track", "ADDED" ), fill( "z1", "fill-2" ) } ) );
    outbox.Push( wxS( "doc" ), wxS( "c:3" ), nlohmann::json::array( { fill( "z1", "fill-3" ) } ) );

    // c:1 keeps z2 only, c:2 keeps the track only, c:3 holds z1's one remaining fill.
    BOOST_REQUIRE_EQUAL( outbox.Size(), 3 );
    BOOST_REQUIRE_EQUAL( outbox.Ops()[0].changes.size(), 1 );
    BOOST_CHECK_EQUAL( outbox.Ops()[0].changes[0].value( "id", "" ), "z2" );
    BOOST_REQUIRE_EQUAL( outbox.Ops()[1].changes.size(), 1 );
    BOOST_CHECK_EQUAL( outbox.Ops()[1].changes[0].value( "id", "" ), "track" );
    BOOST_CHECK_EQUAL( outbox.Ops()[2].changes[0].value( "sexpr", "" ), "fill-3" );

    // An op left with nothing in it is dropped.
    outbox.Push( wxS( "doc" ), wxS( "c:4" ), nlohmann::json::array( { fill( "z1", "fill-4" ) } ) );
    BOOST_REQUIRE_EQUAL( outbox.Size(), 3 );
    BOOST_CHECK_EQUAL( outbox.Ops()[2].clientOpId, wxString( wxS( "c:4" ) ) );

    // Once it is on the wire it is the server's to order; a later fill follows it.
    outbox.Pump( []( const COLLAB_OUTBOX::OP& ) { return true; } );
    outbox.Push( wxS( "doc" ), wxS( "c:5" ), nlohmann::json::array( { fill( "z1", "fill-5" ) } ) );
    BOOST_CHECK_EQUAL( outbox.Size(), 4 );

    // Another document's zones are another matter.
    outbox.Push( wxS( "other" ), wxS( "c:6" ), nlohmann::json::array( { fill( "z1", "x" ) } ) );
    outbox.Push( wxS( "doc" ), wxS( "c:7" ), nlohmann::json::array( { fill( "z9", "y" ) } ) );
    BOOST_CHECK_EQUAL( outbox.Count( wxS( "other" ) ), 1 );
}


// The op journal earlier versions left beside the project was replayed on the next run
// under a new client id; it is removed, not read.
BOOST_AUTO_TEST_CASE( LegacyJournalIsRemoved )
{
    SCRATCH_DIR projects( wxS( "journal" ) );

    wxFileName pro( makeLocalCopy( projects.path, wxS( "Widget" ), wxS( "proj-1" ) ) );
    wxFileName journal( pro.GetPath(), wxS( "oplog-board.ndjson" ) );
    journal.AppendDir( wxS( "Widget.collab" ) );

    {
        wxFFile out( journal.GetFullPath(), wxS( "w" ) );
        out.Write( wxS( "{\"docId\":\"d\",\"clientOpId\":\"c:1\",\"changes\":[]}\n" ) );
    }

    BOOST_REQUIRE( journal.FileExists() );

    COLLAB_OUTBOX::RemoveLegacyJournal( pro.GetPath(), wxS( "Widget" ),
                                        wxS( "oplog-board.ndjson" ) );

    BOOST_CHECK( !journal.FileExists() );

    // The link beside it is untouched.
    BOOST_CHECK( COLLAB_PROJECT::IsLinked( pro.GetPath(), wxS( "Widget" ) ) );
}


BOOST_AUTO_TEST_SUITE_END()
