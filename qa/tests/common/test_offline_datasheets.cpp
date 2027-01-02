/*
 * This program source code file is part of Junction, a KiCad fork.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#include <boost/test/unit_test.hpp>
#include <datasheet/offline.h>
#include <datasheet/offline_policy.h>
#include <qa_utils/file_utils.h>
#include <array>
#include <fstream>


BOOST_AUTO_TEST_SUITE( OfflineDatasheets )

using namespace DATASHEET::OFFLINE;

BOOST_AUTO_TEST_CASE( OnlyDirectPDFs )
{
    BOOST_CHECK( DirectLink( "https://example.com/doc/LM358.PDF" ) );

    for( const char* link : { "http://example.com/a.pdf", "https://login:pass@example.com/a.pdf",
                               "https://example.com:444/a.pdf", "https://localhost/a.pdf",
                               "https://printer.local/a.pdf", "https://127.0.0.1/a.pdf",
                               "https://example.com/${TOKEN}.pdf", "https://example.com/a.pdf?token=1",
                               "https://example.com/a?token=x.pdf", "https://example.com/page.html",
                               "file:///example.com/a.pdf" } )
    {
        BOOST_CHECK_MESSAGE( !DirectLink( link ), link );
    }
}


BOOST_AUTO_TEST_CASE( ResolvedAddressesMustBePublic )
{
    using IP = std::array<unsigned char, 4>;
    BOOST_CHECK( PublicV4( IP{ 93, 184, 216, 34 }.data() ) );

    for( IP ip : { IP{ 127, 0, 0, 1 }, IP{ 10, 0, 0, 1 }, IP{ 172, 31, 1, 1 }, IP{ 192, 168, 0, 1 },
                   IP{ 100, 64, 0, 1 }, IP{ 169, 254, 169, 254 }, IP{ 224, 0, 0, 1 }, IP{ 0, 0, 0, 0 } } )
    {
        BOOST_CHECK( !PublicV4( ip.data() ) );
    }

    using IP6 = std::array<unsigned char, 16>;
    BOOST_CHECK( PublicV6( IP6{ 0x26, 0x06, 0x47, 0 }.data() ) );
    BOOST_CHECK( !PublicV6( IP6{ 0xfe, 0x80 }.data() ) );
    BOOST_CHECK( !PublicV6( IP6{ 0xfc, 0 }.data() ) );
    BOOST_CHECK( !PublicV6( IP6{ 0x20, 0x02 }.data() ) );
    BOOST_CHECK( !PublicV6( IP6{ 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 127, 0, 0, 1 }.data() ) );
}


BOOST_AUTO_TEST_CASE( BrowserCompatibleFilename )
{
    BOOST_CHECK_EQUAL( Filename( "https://example.com/Stm32__F4-01.PDF" ), "Stm32-F4-01-088948f5d4b1de91.pdf" );
    BOOST_CHECK_EQUAL( Filename( "https://example.com/.pdf" ), "datasheet-9418b6823167641f.pdf" );
    BOOST_CHECK_NE( Filename( "https://a.com/part.pdf" ), Filename( "https://b.com/part.pdf" ) );
}


BOOST_AUTO_TEST_CASE( ReuseCompleteFilesOnly )
{
    namespace fs = std::filesystem;
    KI_TEST::SCOPED_TEMP_DIR root( wxS( "junction-datasheets" ) );
    const wxString url = wxS( "  https://example.com/sample.pdf#page=2  " );
    const auto dir = root.Path() / "datasheets";
    const auto file = dir / "sample-ca902c2387cda7b6.pdf";

    BOOST_CHECK( DATASHEET::LocalCopy( root.PathStr(), url ).empty() );
    BOOST_CHECK( !fs::exists( dir ) );

    fs::create_directory( dir );
    std::ofstream( file ) << "<html>login</html>";
    BOOST_CHECK( DATASHEET::LocalCopy( root.PathStr(), url ).empty() );
    std::ofstream( file ) << "%PDF-1.7\ntruncated";
    BOOST_CHECK( DATASHEET::LocalCopy( root.PathStr(), url ).empty() );
    std::ofstream( file ) << "%PDF-1.7\nstartxref\n0\n%%EOF\n";
    BOOST_CHECK( DATASHEET::LocalCopy( root.PathStr(), url ) == FromFsPath( file ) );

#ifndef _WIN32
    fs::rename( file, dir / "other.pdf" );
    fs::create_symlink( "other.pdf", file );
    BOOST_CHECK( DATASHEET::LocalCopy( root.PathStr(), url ).empty() );
    fs::remove( file );
    fs::rename( dir / "other.pdf", file );
    fs::rename( dir, root.Path() / "outside" );
    fs::create_directory_symlink( "outside", dir );
    BOOST_CHECK( DATASHEET::LocalCopy( root.PathStr(), url ).empty() );
#endif
}

BOOST_AUTO_TEST_SUITE_END()
