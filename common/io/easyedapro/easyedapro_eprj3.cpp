/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 2
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, you may find one here:
 * http://www.gnu.org/licenses/old-licenses/gpl-2.0.html
 * or you may search the http://www.gnu.org website for the version 2 license,
 * or you may write to the Free Software Foundation, Inc.,
 * 51 Franklin Street, Fifth Floor, Boston, MA  02110-1301, USA
 */

/*
 * EasyEDA Pro .eprj3 projects are folders: an index file "<name>.eprj3" (JSON) and the same v3 log
 * documents an .epro2 holds in its single .epru entry, spread over files:
 *
 *   <name>.eprj3                      index: name, boards, schematics, sheets, pcbs, panels
 *   sch/<schematic>/<sheet>.esch2     SCH_PAGE (or SIMULATION) plus the SYMBOL, DEVICE,
 *                                     FOOTPRINT and BLOB documents its parts use
 *   sch/<schematic>/<schematic>.ecfg  SCH (or SIMULATION_SCH) document
 *   pcb/<pcb>.epcb2                   PCB plus the FOOTPRINT, SYMBOL, DEVICE and FONT documents
 *   panel/<panel>.epan2               PANEL
 *
 * Two things differ from the .epro2 documents (format published by EasyEDA in
 * github.com/easyeda/easyeda-client-cli and the eprj3 project notes):
 *
 * - Schematic documents may be stored Y-up: the CANVAS row (or the rows themselves) carry
 *   "yAxisDirection":"up" and every Y coordinate is negated.  The .epro2 importers read Y-down, so
 *   those documents are flipped back here and the marker removed.
 * - There are no BOARD documents; boards live in the index ("profile.boards").  They are rebuilt
 *   as BOARD documents so the project index sees the same board/schematic/PCB pairs.
 *
 * Sheet, PCB and schematic names come from the file and folder names.
 */

#include "easyedapro_v3_parser.h"

#include <ki_exception.h>
#include <json_common.h>

#include <algorithm>
#include <set>

#include <wx/arrstr.h>
#include <wx/dir.h>
#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/intl.h>
#include <wx/mstream.h>
#include <wx/wfstream.h>


using EASYEDAPRO::V3_DOC_RAW;
using EASYEDAPRO::V3_ROW;


namespace
{

std::string toStd( const wxString& aStr )
{
    return std::string( aStr.utf8_str() );
}


bool readFile( const wxString& aFileName, std::string& aText )
{
    wxFFile file( aFileName, wxS( "rb" ) );

    if( !file.IsOpened() )
        return false;

    wxFileOffset len = file.Length();

    if( len < 0 )
        return false;

    aText.resize( static_cast<size_t>( len ) );

    return len == 0 || file.Read( aText.data(), aText.size() ) == aText.size();
}


/// Source files of a project folder, by extension.  Anything else (images, notes, the index
/// itself) is skipped.
bool isSourceFile( const wxString& aExt )
{
    static const std::set<wxString> c_exts = { wxS( "esch2" ), wxS( "epcb2" ), wxS( "epan2" ),
                                               wxS( "ecfg" ),  wxS( "esym2" ), wxS( "efoo2" ),
                                               wxS( "edev2" ) };

    return c_exts.contains( aExt.Lower() );
}


bool hasUpMarker( const nlohmann::json& aInner )
{
    if( !aInner.is_object() )
        return false;

    auto it = aInner.find( "yAxisDirection" );
    return it != aInner.end() && it->is_string() && it->get<std::string>() == "up";
}


/// Negate the Y coordinates of one v3 record (schematic family), in place.  A symbol's PART BBOX is not
/// flipped by EasyEDA, so it is left alone (only plain coordinate keys are).
void flipY( nlohmann::json& aValue )
{
    static const std::set<std::string> c_yKeys = { "y",       "startY", "endY",  "referY",
                                                   "centerY", "dotY1",  "dotY2", "originY" };

    if( aValue.is_object() )
    {
        aValue.erase( "yAxisDirection" );

        for( auto it = aValue.begin(); it != aValue.end(); ++it )
        {
            if( it.key() == "attrs" )
                continue;   // component attribute map: strings only

            if( it.value().is_number() && c_yKeys.contains( it.key() ) )
            {
                if( it.value().is_number_integer() )
                    it.value() = -it.value().get<int64_t>();
                else
                    it.value() = -it.value().get<double>();
            }
            else if( it.value().is_object() || it.value().is_array() )
            {
                flipY( it.value() );
            }
        }
    }
    else if( aValue.is_array() )
    {
        for( nlohmann::json& item : aValue )
        {
            if( item.is_object() || item.is_array() )
                flipY( item );
        }
    }
}


void normaliseYAxis( V3_DOC_RAW& aDoc )
{
    if( aDoc.docType == wxS( "PCB" ) || aDoc.docType == wxS( "FOOTPRINT" ) )
        return;

    bool up = hasUpMarker( aDoc.head );

    for( const V3_ROW& row : aDoc.rows )
    {
        if( row.type == wxS( "CANVAS" ) && row.inner.is_object() && row.inner.contains( "yAxisDirection" ) )
        {
            // An explicit CANVAS marker decides for the whole document.
            up = hasUpMarker( row.inner );
            break;
        }

        up = up || hasUpMarker( row.inner );
    }

    if( !up )
    {
        for( V3_ROW& row : aDoc.rows )
        {
            if( row.inner.is_object() )
                row.inner.erase( "yAxisDirection" );
        }

        return;
    }

    for( V3_ROW& row : aDoc.rows )
        flipY( row.inner );
}


V3_ROW* findRow( V3_DOC_RAW& aDoc, const wxString& aId )
{
    auto it = aDoc.rowById.find( aId );
    return it == aDoc.rowById.end() ? nullptr : &aDoc.rows[it->second];
}


nlohmann::json& metaOf( V3_DOC_RAW& aDoc )
{
    if( V3_ROW* row = findRow( aDoc, wxS( "META" ) ) )
    {
        if( !row->inner.is_object() )
            row->inner = nlohmann::json::object();

        return row->inner;
    }

    V3_ROW row;
    row.type = wxS( "META" );
    row.id = wxS( "META" );
    row.outer = nlohmann::json::object( { { "type", "META" }, { "id", "META" } } );
    row.inner = nlohmann::json::object();

    aDoc.rowById[row.id] = aDoc.rows.size();
    aDoc.rows.push_back( std::move( row ) );

    return aDoc.rows.back().inner;
}


/// The characters a file name cannot hold, which EasyEDA leaves out of the file it names after a title.
wxString fileSafe( const wxString& aTitle )
{
    wxString out;

    for( wxUniChar c : aTitle )
    {
        if( !wxString( wxS( "/\\:*?\"<>|" ) ).Contains( wxString( c ) ) )
            out += c;
    }

    return out;
}


wxString jsonString( const nlohmann::json& aObj, const char* aKey )
{
    if( !aObj.is_object() )
        return wxEmptyString;

    auto it = aObj.find( aKey );

    if( it == aObj.end() || !it->is_string() )
        return wxEmptyString;

    return wxString::FromUTF8( it->get<std::string>() );
}

} // namespace


void EASYEDAPRO::MergeV3Doc( V3_DOC_RAW& aInto, V3_DOC_RAW&& aFrom )
{
    for( V3_ROW& row : aFrom.rows )
    {
        if( row.id.empty() )
            continue;

        auto it = aInto.rowById.find( row.id );

        if( it == aInto.rowById.end() )
        {
            aInto.rowById[row.id] = aInto.rows.size();
            aInto.rows.push_back( std::move( row ) );
        }
        else if( row.ticket > aInto.rows[it->second].ticket )
        {
            aInto.rows[it->second] = std::move( row );
        }
    }
}


bool EASYEDAPRO::IsEprj3File( const wxString& aFileName )
{
    if( wxFileName( aFileName ).GetExt().Lower() != wxS( "eprj3" ) )
        return false;

    std::string text;

    if( !readFile( aFileName, text ) )
        return false;

    try
    {
        nlohmann::json index = nlohmann::json::parse( text );
        return index.is_object() && ( index.contains( "profile" ) || index.contains( "name" ) );
    }
    catch( ... )
    {
        return false;
    }
}


std::vector<V3_DOC_RAW> EASYEDAPRO::ReadEprj3Docs( const wxString& aFileName, nlohmann::json& aProject2 )
{
    wxFileName  indexFn( aFileName );
    std::string text;

    if( !readFile( aFileName, text ) )
        THROW_IO_ERRORF( _( "Cannot read EasyEDA Pro project '%s'." ), aFileName );

    nlohmann::json index;

    try
    {
        index = nlohmann::json::parse( text );
    }
    catch( std::exception& e )
    {
        THROW_IO_ERRORF( _( "'%s' is not a valid EasyEDA Pro .eprj3 project index: %s" ), aFileName, e.what() );
    }

    wxString projectName = jsonString( index, "name" );

    if( projectName.empty() )
        projectName = indexFn.GetName();

    aProject2 = nlohmann::json::object( { { "title", toStd( projectName ) } } );

    const nlohmann::json  empty = nlohmann::json::object();
    const nlohmann::json& profile = index.contains( "profile" ) && index["profile"].is_object() ? index["profile"]
                                                                                                 : empty;

    // A document's name is its file's name; the index keeps the full title when the file name had to
    // leave characters out ("CLOCK/PCIE" is saved as "CLOCKPCIE.esch2").
    auto titleFor = [&]( const char* aSection, const char* aKey, const wxString& aUuid, const wxString& aStem )
    {
        if( profile.contains( aSection ) && profile[aSection].is_object() )
        {
            auto entry = profile[aSection].find( toStd( aUuid ) );

            if( entry != profile[aSection].end() )
            {
                wxString title = jsonString( *entry, aKey );

                if( !title.empty() && fileSafe( title ) == aStem )
                    return title;
            }
        }

        return aStem;
    };

    wxArrayString files;
    wxDir::GetAllFiles( indexFn.GetPath(), &files, wxEmptyString, wxDIR_FILES | wxDIR_DIRS );
    files.Sort();

    std::vector<V3_DOC_RAW> docs;
    std::map<wxString, wxString> schByFolder;   // folder path -> SCH uuid (from its .ecfg)

    struct PAGE_FILE
    {
        size_t   doc;
        wxString folder;
    };

    std::vector<PAGE_FILE> pages;

    for( const wxString& path : files )
    {
        wxFileName fn( path );

        if( !isSourceFile( fn.GetExt() ) )
            continue;

        if( !readFile( path, text ) )
            THROW_IO_ERRORF( _( "Cannot read '%s'." ), path );

        size_t              first = docs.size();
        wxMemoryInputStream stream( text.data(), text.size() );

        V3ParseDocStream( stream, path, docs );

        for( size_t i = first; i < docs.size(); ++i )
        {
            V3_DOC_RAW& doc = docs[i];
            normaliseYAxis( doc );

            if( doc.docType == wxS( "SCH" ) || doc.docType == wxS( "SIMULATION_SCH" ) )
            {
                metaOf( doc )["title"] = toStd( doc.docType == wxS( "SCH" )
                                                        ? titleFor( "schematics", "name", doc.uuid, fn.GetName() )
                                                        : titleFor( "simSchematics", "title", doc.uuid, fn.GetName() ) );
                schByFolder[fn.GetPath()] = doc.uuid;
            }
            else if( doc.docType == wxS( "SCH_PAGE" ) || doc.docType == wxS( "SIMULATION" ) )
            {
                metaOf( doc )["title"] = toStd( doc.docType == wxS( "SCH_PAGE" )
                                                        ? titleFor( "sheets", "title", doc.uuid, fn.GetName() )
                                                        : titleFor( "simulations", "title", doc.uuid, fn.GetName() ) );
                pages.push_back( { i, fn.GetPath() } );
            }
            else if( doc.docType == wxS( "PCB" ) )
            {
                metaOf( doc )["title"] = toStd( titleFor( "pcbs", "title", doc.uuid, fn.GetName() ) );
            }
            else if( doc.docType == wxS( "PANEL" ) )
            {
                metaOf( doc )["title"] = toStd( titleFor( "panels", "title", doc.uuid, fn.GetName() ) );
            }
        }
    }

    // Sheets name their schematic in META; fill it in from the folder when the page lacks it,
    // and take the sheet order from the index.
    for( const PAGE_FILE& page : pages )
    {
        V3_DOC_RAW&     doc = docs[page.doc];
        nlohmann::json& meta = metaOf( doc );

        if( jsonString( meta, "schematic" ).empty() && jsonString( meta, "simSchematic" ).empty() )
        {
            if( auto it = schByFolder.find( page.folder ); it != schByFolder.end() )
                meta[doc.docType == wxS( "SIMULATION" ) ? "simSchematic" : "schematic"] = toStd( it->second );
        }

        if( profile.contains( "sheets" ) && profile["sheets"].is_object() )
        {
            auto sheet = profile["sheets"].find( toStd( doc.uuid ) );

            if( sheet != profile["sheets"].end() && sheet->is_object() && sheet->contains( "zIndex" )
                && ( *sheet )["zIndex"].is_number() )
            {
                meta["zIndex"] = ( *sheet )["zIndex"];
            }
        }
    }

    // Boards are only in the index.
    if( profile.contains( "boards" ) && profile["boards"].is_object() )
    {
        for( const auto& [uuid, board] : profile["boards"].items() )
        {
            V3_DOC_RAW doc;
            doc.docType = wxS( "BOARD" );
            doc.uuid = wxString::FromUTF8( uuid );
            doc.head = nlohmann::json::object( { { "docType", "BOARD" }, { "uuid", uuid } } );

            nlohmann::json& meta = metaOf( doc );
            meta["title"] = board.is_object() && board.contains( "title" ) ? board["title"] : nlohmann::json( uuid );

            if( board.is_object() && board.contains( "zIndex" ) )
                meta["zIndex"] = board["zIndex"];

            docs.push_back( std::move( doc ) );
        }
    }

    bool hasDesign = std::any_of( docs.begin(), docs.end(),
                                  []( const V3_DOC_RAW& aDoc )
                                  {
                                      return aDoc.docType == wxS( "PCB" ) || aDoc.docType == wxS( "SCH_PAGE" );
                                  } );

    if( !hasDesign )
    {
        THROW_IO_ERRORF( _( "The EasyEDA Pro project '%s' has no schematic sheets or PCBs next to it. "
                            "Keep the .eprj3 file inside its project folder (with the sch/ and pcb/ "
                            "folders), or upload the whole folder as a .zip." ),
                         aFileName );
    }

    return docs;
}
