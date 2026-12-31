/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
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

#include <collab/collab_vendor_parts.h>
#include <collab/collab_rest.h>
#include <collab/collab_auth.h>
#include <collab/collab_session.h>
#include <collab/vendor_bom.h>
#include <string_utils.h>

#include <eda_pattern_match.h>
#include <lib_tree_model_adapter.h>
#include <libraries/library_manager.h>
#include <libraries/library_table.h>
#include <pgm_base.h>
#include <project.h>
#include <settings/common_settings.h>

#include <wx/ffile.h>
#include <wx/app.h>
#include <wx/intl.h>
#include <wx/menu.h>
#include <wx/utils.h>
#include <wx/weakref.h>
#include <wx/window.h>
#include <confirm.h>
#include <algorithm>
#include <set>
#include <string_view>
#include <thread>
#include <utility>


namespace
{
struct PART_SOURCE
{
    const char* id;
    const char* label;
};

// The order the menus list them (src/parts/sources.rs, web library/shown-sources.ts)
const PART_SOURCE PART_SOURCES[] = { { "kicad", "KiCad Libraries" }, { "lcsc", "LCSC" }, { "mouser", "Mouser" },
                                     { "digikey", "DigiKey" },       { "farnell", "Farnell" } };

constexpr int SHOW_IN_SEARCH_ID = wxID_HIGHEST + 7100;


// Shared by the symbol and footprint choosers. All mutations happen on the UI thread.
struct SOURCE_SETTINGS
{
    std::set<std::string>                hidden;
    std::set<std::string>                confirmed;
    bool                                 fetching = false;
    std::optional<std::set<std::string>> saving;
    std::vector<std::function<void()>>   loaded;
    std::vector<std::function<void()>>   waiting;
    wxWeakRef<wxWindow>                  parent;
    std::function<void()>                changed;
};


SOURCE_SETTINGS& sources()
{
    static SOURCE_SETTINGS settings;
    return settings;
}


bool hasVendor( const std::set<std::string>& aHidden )
{
    for( const PART_SOURCE& source : PART_SOURCES )
    {
        if( std::string_view( source.id ) != "kicad" && !aHidden.contains( source.id ) )
            return true;
    }

    return false;
}


/// A vendor search result as a chooser row (see BuildTreeRows)
class VENDOR_TREE_ITEM : public LIB_TREE_ITEM
{
public:
    VENDOR_TREE_ITEM( const wxString& aNickname, const wxString& aName, const wxString& aDesc,
                      std::vector<SEARCH_TERM> aTerms ) :
            m_nickname( aNickname ),
            m_name( aName ),
            m_desc( aDesc ),
            m_terms( std::move( aTerms ) )
    {}

    LIB_ID GetLIB_ID() const override
    {
        LIB_ID id;
        id.SetLibNickname( m_nickname );
        id.SetLibItemName( m_name );
        return id;
    }

    wxString                  GetName() const override { return m_name; }
    wxString                  GetLibNickname() const override { return m_nickname; }
    wxString                  GetDesc() override { return m_desc; }
    std::vector<SEARCH_TERM>& GetSearchTerms() override { return m_terms; }

private:
    wxString                 m_nickname;
    wxString                 m_name;
    wxString                 m_desc;
    std::vector<SEARCH_TERM> m_terms;
};


/// The folder beside the project that keeps libraries the collaboration features write.
wxString libraryDir()
{
    COMMON_SETTINGS* settings = Pgm().GetCommonSettings();
    wxString         dir = settings ? settings->m_Collab.local_library_dir : wxString();

    return dir.IsEmpty() ? wxString( wxS( "collab-libs" ) ) : dir;
}


/// Some other library already answers to aNickname in this project (any scope).
bool nicknameTakenElsewhere( LIBRARY_TABLE_TYPE aType, const wxString& aNickname, const wxString& aOurUri )
{
    std::optional<LIBRARY_MANAGER_ADAPTER*> adapter = Pgm().GetLibraryManager().Adapter( aType );

    if( !adapter )
        return false;

    std::optional<LIBRARY_TABLE_ROW*> row = ( *adapter )->GetRow( aNickname );

    return row && *row && ( *row )->URI() != aOurUri;
}

} // namespace


wxString COLLAB_VENDOR_PARTS::Text( const nlohmann::json& aObject, const char* aKey )
{
    if( !aObject.is_object() )
        return wxEmptyString;

    auto it = aObject.find( aKey );

    if( it == aObject.end() || !it->is_string() )
        return wxEmptyString;

    return wxString::FromUTF8( it->get<std::string>() );
}


wxString COLLAB_VENDOR_PARTS::TableUri( const wxString& aNickname, const wxString& aExtension )
{
    return wxS( "${KIPRJMOD}/" ) + libraryDir() + wxS( "/" ) + aNickname + aExtension;
}


wxFileName COLLAB_VENDOR_PARTS::LibraryPath( PROJECT& aProject, const wxString& aNickname,
                                             const wxString& aExtension )
{
    wxFileName fn( aProject.GetProjectPath(), aNickname + aExtension );
    fn.AppendDir( libraryDir() );
    return fn;
}


wxString COLLAB_VENDOR_PARTS::LibraryNickname( PROJECT& aProject )
{
    const wxString preferred = wxS( "LCSC" );

    if( !nicknameTakenElsewhere( LIBRARY_TABLE_TYPE::SYMBOL, preferred, TableUri( preferred, wxS( ".kicad_sym" ) ) )
        && !nicknameTakenElsewhere( LIBRARY_TABLE_TYPE::FOOTPRINT, preferred, TableUri( preferred, wxS( ".pretty" ) ) ) )
    {
        return preferred;
    }

    return wxS( "Junction_LCSC" );
}


bool COLLAB_VENDOR_PARTS::EnsureProjectRow( LIBRARY_TABLE_TYPE aType, const wxString& aNickname,
                                            const wxString& aUri, wxString& aError )
{
    LIBRARY_MANAGER&              manager = Pgm().GetLibraryManager();
    std::optional<LIBRARY_TABLE*> table = manager.Table( aType, LIBRARY_TABLE_SCOPE::PROJECT );

    if( !table || !*table )
    {
        aError = _( "The project's library table could not be opened." );
        return false;
    }

    if( ( *table )->HasRow( aNickname ) )
        return true;

    LIBRARY_TABLE_ROW& row = ( *table )->InsertRow();
    row.SetNickname( aNickname );
    row.SetURI( aUri );
    row.SetType( wxS( "KiCad" ) );
    row.SetOptions( wxString() );
    row.SetDescription( _( "Vendor parts (LCSC, Mouser, DigiKey, Farnell) placed from Junction" ) );
    row.SetOk( true );

    if( !( *table )->Save() )
    {
        aError = _( "The project's library table could not be saved." );
        return false;
    }

    return true;
}


bool COLLAB_VENDOR_PARTS::InstallFootprint( PROJECT& aProject, const nlohmann::json& aPart,
                                            const wxString& aNickname, LIB_ID& aFootprint, wxString& aError )
{
    aFootprint = LIB_ID();

    const nlohmann::json cad = aPart.is_object() ? aPart.value( "cad", nlohmann::json() ) : nlohmann::json();
    const nlohmann::json fp = cad.is_object() ? cad.value( "footprint", nlohmann::json() ) : nlohmann::json();
    wxString             fpid = Text( fp, "fpid" );
    std::string          fpText = fp.is_object() ? fp.value( "sexpr", std::string() ) : std::string();

    if( fpid.IsEmpty() )
        return true;

    if( aFootprint.Parse( fpid ) >= 0 )
    {
        aError = wxString::Format( _( "The part's footprint name '%s' is not valid." ), fpid );
        return false;
    }

    // A KiCad standard footprint, or nothing to write
    if( fpText.empty() || !fpid.StartsWith( aNickname + wxS( ":" ) ) )
        return true;

    if( aProject.GetProjectPath().IsEmpty() )
    {
        aError = _( "Save the design as a project first: vendor parts are kept with the project." );
        return false;
    }

    wxFileName dir = LibraryPath( aProject, aNickname, wxS( ".pretty" ) );
    wxFileName file( dir.GetFullPath(), fpid.AfterFirst( ':' ), wxS( "kicad_mod" ) );

    if( !wxFileName::DirExists( dir.GetFullPath() )
        && !wxFileName::Mkdir( dir.GetFullPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
    {
        aError = wxString::Format( _( "Could not create '%s'." ), dir.GetFullPath() );
        return false;
    }

    wxFFile out( file.GetFullPath(), wxS( "wb" ) );

    if( !out.IsOpened() || !out.Write( fpText.data(), fpText.size() ) )
    {
        aError = wxString::Format( _( "Could not write '%s'." ), file.GetFullPath() );
        return false;
    }

    out.Close();

    if( !EnsureProjectRow( LIBRARY_TABLE_TYPE::FOOTPRINT, aNickname, TableUri( aNickname, wxS( ".pretty" ) ),
                           aError ) )
    {
        return false;
    }

    Pgm().GetLibraryManager().ReloadLibraryEntry( LIBRARY_TABLE_TYPE::FOOTPRINT, aNickname,
                                                  LIBRARY_TABLE_SCOPE::PROJECT );
    return true;
}


wxString COLLAB_VENDOR_PARTS::VendorName( const nlohmann::json& aResult )
{
    wxString name = Text( aResult, "vendor_name" );

    if( !name.IsEmpty() )
        return name;

    wxString vendor = Text( aResult, "vendor" );

    if( vendor == wxS( "lcsc" ) )
        return wxS( "LCSC" );
    else if( vendor == wxS( "mouser" ) )
        return wxS( "Mouser" );
    else if( vendor == wxS( "digikey" ) )
        return wxS( "DigiKey" );
    else if( vendor == wxS( "farnell" ) )
        return wxS( "Farnell" );

    return vendor;
}


wxString COLLAB_VENDOR_PARTS::ResultTitle( const nlohmann::json& aResult )
{
    return VendorName( aResult ) + wxS( " " ) + Text( aResult, "vendor_id" );
}


nlohmann::json COLLAB_VENDOR_PARTS::Results( const nlohmann::json& aAnswer )
{
    nlohmann::json results = aAnswer.is_object() ? aAnswer.value( "results", nlohmann::json::array() )
                                                 : nlohmann::json::array();

    return results.is_array() ? results : nlohmann::json::array();
}


std::string COLLAB_VENDOR_PARTS::Key( const nlohmann::json& aResult )
{
    if( !aResult.is_object() )
        return std::string();

    std::string vendor = aResult.value( "vendor", std::string() );
    std::string id = aResult.value( "vendor_id", std::string() );

    return vendor.empty() || id.empty() ? std::string() : vendor + ":" + id;
}


int COLLAB_VENDOR_PARTS::TREE_ROWS::RowOf( const LIB_ID& aLibId ) const
{
    if( !LIB_TREE_MODEL_ADAPTER::IsSourceLibId( aLibId ) )
        return -1;

    auto it = rowOf.find( wxString( aLibId.GetLibNickname().wx_str() ) );
    return it != rowOf.end() ? it->second : -1;
}


void COLLAB_VENDOR_PARTS::BuildTreeRows( const nlohmann::json& aResults, const wxString& aQuery,
                                         TREE_ROWS& aOut, bool aSearching )
{
    aOut.items.clear();
    aOut.rows.clear();
    aOut.origins.clear();
    aOut.rowOf.clear();

    // Hand off to the group spinner once there are matches. Removing a busy row
    // above the first result as the last vendor finishes would shift every part.
    // Its search term is the search text itself, so the tree's filter keeps it; it names no part
    // (RowOf gives -1).
    if( aSearching && !aQuery.IsEmpty() && aResults.empty() )
    {
        std::vector<SEARCH_TERM> terms;
        terms.emplace_back( aQuery, 8 );

        aOut.items.push_back( std::make_unique<VENDOR_TREE_ITEM>(
                LIB_TREE_MODEL_ADAPTER::SourceLibPrefix() + wxS( "~searching" ), _( "Searching Vendors..." ),
                wxString::Format( _( "for \"%s\"" ), aQuery ), std::move( terms ) ) );
        aOut.rows.push_back( aOut.items.back().get() );
        aOut.origins.push_back( LIB_TREE_MODEL_ADAPTER::BusyRowOrigin() );
    }

    if( !aResults.is_array() )
        return;

    for( int row = 0; row < (int) aResults.size(); ++row )
    {
        const nlohmann::json& hit = aResults[row];
        wxString              vendor = Text( hit, "vendor" );
        wxString              vendorId = Text( hit, "vendor_id" );

        if( vendor.IsEmpty() || vendorId.IsEmpty() )
            continue;

        wxString nickname = LIB_TREE_MODEL_ADAPTER::SourceLibPrefix()
                            + wxString( LIB_ID::FixIllegalLibNicknameChars( vendor + wxS( "/" ) + vendorId ).wx_str() );

        // Listed twice by the server
        if( aOut.rowOf.count( nickname ) )
            continue;

        aOut.rowOf[nickname] = row;

        wxString mpn = Text( hit, "mpn" );
        wxString maker = Text( hit, "manufacturer" );
        wxString description = Text( hit, "description" );
        wxString package = Text( hit, "package" );
        wxString name = wxString( LIB_ID::FixIllegalLibItemChars( mpn.IsEmpty() ? vendorId : mpn ).wx_str() );

        // "Price · stock - Manufacturer - description", as the web chooser describes a vendor row
        nlohmann::json listing = VENDOR_BOM::ListingPrice( hit.contains( "prices" ) ? hit["prices"] : nlohmann::json(),
                                                           hit.contains( "stock" ) ? hit["stock"] : nlohmann::json() );
        wxString       desc = wxString::FromUTF8( listing["text"].get<std::string>() );

        if( !maker.IsEmpty() )
            desc << wxS( " \u2014 " ) << maker;

        if( !description.IsEmpty() )
            desc << ( desc.IsEmpty() ? wxString() : wxString( wxS( " \u2014 " ) ) ) << description;

        std::vector<SEARCH_TERM> terms;
        terms.emplace_back( name, 8, true );
        terms.emplace_back( vendorId, 8 );
        terms.emplace_back( VendorName( hit ), 4 );

        if( !maker.IsEmpty() )
            terms.emplace_back( maker, 4 );

        if( !package.IsEmpty() )
            terms.emplace_back( package, 4 );

        if( !description.IsEmpty() )
            terms.emplace_back( description, 1 );

        if( !aQuery.IsEmpty() )
            terms.emplace_back( aQuery, 1 );

        aOut.items.push_back( std::make_unique<VENDOR_TREE_ITEM>( nickname, name, desc, std::move( terms ) ) );
        aOut.rows.push_back( aOut.items.back().get() );
        aOut.origins.push_back( vendor.Lower() );
    }
}


// Only the main thread touches this state. Workers keep a weak reference so that a
// closed chooser, a different query or an explicit refresh invalidates pending answers.
struct COLLAB_VENDOR_PARTS::CHOOSER_SEARCH::STATE : std::enable_shared_from_this<STATE>
{
    struct REQUEST
    {
        std::set<std::string> classes;
        nlohmann::json        answer;
        bool                  pending = true;
        bool                  hiddenWhilePending = false;
        unsigned              arrival = 0;
    };

    wxString                                           server, token, query;
    std::set<std::string>                              assembly;
    std::map<std::string, REQUEST>                     requests;
    unsigned                                           arrivals = 0;
    std::function<void( const nlohmann::json&, bool )> update;
    bool                                               waiting = false;
    bool                                               lastDone = false;
    nlohmann::json                                     lastResults = nlohmann::json::array();

    void fetch( const std::string& aVendor, const std::set<std::string>& aClasses )
    {
        std::thread(
                [weak = weak_from_this(), url = server, auth = token, text = query, aVendor, aClasses]()
                {
                    COLLAB_REST::ERROR_INFO       error;
                    std::optional<nlohmann::json> answer;

                    if( text.empty() )
                    {
                        answer = COLLAB_REST::CallJson( url, auth, wxS( "GET" ), wxS( "/api/parts/recent?limit=20" ),
                                                       nullptr, &error );
                    }
                    else
                    {
                        wxString classes;

                        for( const std::string& item : aClasses )
                        {
                            if( !classes.empty() )
                                classes << wxS( "," );

                            classes << wxString::FromUTF8( item );
                        }

                        answer = COLLAB_REST::SearchParts( url, auth, text, 25, &error, wxString::FromUTF8( aVendor ),
                                                          classes );
                    }

                    if( !wxTheApp || weak.expired() )
                        return;

                    if( !answer )
                    {
                        auto message = COLLAB_REST::DescribeError( error ).ToStdString( wxConvUTF8 );
                        nlohmann::json failure = { { "vendor", aVendor }, { "message", message } };
                        answer = nlohmann::json{ { "errors", nlohmann::json::array( { failure } ) } };
                    }

                    wxTheApp->CallAfter(
                            [weak, aVendor, aClasses, answer = std::move( *answer )]() mutable
                            {
                                auto state = weak.lock();

                                if( !state )
                                    return;

                                auto it = state->requests.find( aVendor );

                                if( it == state->requests.end() || it->second.classes != aClasses )
                                    return; // Already widened the LCSC search.

                                // A hide may have reached the server before the search. Its
                                // "skipped" reply isn't a cached search with zero matches.
                                if( answer.contains( "skipped" ) && !answer["skipped"].empty()
                                    && ( HiddenSources().contains( aVendor ) || it->second.hiddenWhilePending ) )
                                {
                                    state->requests.erase( it );
                                }
                                else
                                {
                                    it->second.answer = std::move( answer );
                                    it->second.pending = false;

                                    if( !it->second.arrival )
                                        it->second.arrival = ++state->arrivals;
                                }

                                if( !HiddenSources().contains( aVendor ) )
                                    state->refresh();
                            } );
                } )
                .detach();
    }

    // Reuse in-flight and complete requests. If the server still considers this vendor
    // hidden, defer just this request until the preference PUT has completed.
    const REQUEST* requestFor( const std::string& aVendor, bool& aDone )
    {
        auto it = requests.find( aVendor );
        bool missing = it == requests.end();
        bool widen = !missing && !it->second.classes.empty()
                     && ( assembly.empty() || !std::includes( it->second.classes.begin(), it->second.classes.end(),
                                                              assembly.begin(), assembly.end() ) );

        if( missing || widen )
        {
            aDone = false;
            SOURCE_SETTINGS& prefs = sources();

            if( !aVendor.empty() && ( prefs.fetching || prefs.confirmed.contains( aVendor )
                                      || ( prefs.saving && prefs.saving->contains( aVendor ) ) ) )
            {
                if( !waiting )
                {
                    waiting = true;
                    prefs.waiting.push_back(
                            [weak = weak_from_this()]()
                            {
                                if( auto state = weak.lock() )
                                {
                                    state->waiting = false;
                                    state->refresh();
                                }
                            } );
                }

                return missing ? nullptr : &it->second;
            }

            // A restricted initial search lets the server filter a larger LCSC page.
            // On widening, fetch all classes once and filter locally.
            it = requests.try_emplace( aVendor ).first;
            REQUEST& request = it->second;
            request.classes = aVendor == "lcsc" && !widen ? assembly : std::set<std::string>{};
            request.pending = true;
            request.hiddenWhilePending = false;
            fetch( aVendor, request.classes );
        }

        aDone &= !it->second.pending;
        return &it->second;
    }

    void refresh( bool aRefilter = false )
    {
        std::vector<std::string> vendors;

        if( query.empty() )
        {
            // One request for the whole recent list, preserving placement order.
            vendors.emplace_back();
        }
        else
        {
            // A bare C number names an LCSC part. Other vendors would only return noise.
            bool lcscNumber = query.length() >= 2 && ( query[0] == 'C' || query[0] == 'c' )
                              && query.Mid( 1 ).IsNumber();

            for( const PART_SOURCE& source : PART_SOURCES )
            {
                std::string id = source.id;

                if( id == "kicad" || ( lcscNumber && id != "lcsc" ) )
                    continue;

                if( !HiddenSources().contains( id ) )
                    vendors.push_back( id );
                else if( auto it = requests.find( id ); it != requests.end() && it->second.pending )
                    it->second.hiddenWhilePending = true;
            }
        }

        bool done = true;
        int  hidden = 0;
        nlohmann::json merged = { { "results", nlohmann::json::array() }, { "errors", nlohmann::json::array() } };

        // Append late results below the ones already shown. Toggling a source
        // restores its original position among the other suppliers.
        std::vector<const REQUEST*> visible;

        for( const std::string& vendor : vendors )
        {
            if( const REQUEST* request = requestFor( vendor, done ); request && request->arrival )
                visible.push_back( request );
        }

        std::sort( visible.begin(), visible.end(),
                   []( const REQUEST* a, const REQUEST* b ) { return a->arrival < b->arrival; } );

        for( const REQUEST* request : visible )
        {
            const auto& answer = request->answer;

            if( answer.contains( "results" ) && answer["results"].is_array() )
            {
                for( const auto& hit : answer["results"] )
                {
                    std::string id = Text( hit, "vendor" ).ToStdString();

                    if( HiddenSources().contains( id ) )
                        continue;

                    if( id == "lcsc" && !assembly.empty() && !assembly.contains( Text( hit, "assembly" ).ToStdString() ) )
                        continue;

                    merged["results"].push_back( hit );
                }
            }

            if( answer.contains( "errors" ) && answer["errors"].is_array() )
            {
                for( const auto& e : answer["errors"] )
                {
                    if( Text( e, "code" ) != wxS( "vendor_not_configured" ) )
                        merged["errors"].push_back( e );
                }
            }

            if( answer.contains( "hidden" ) && answer["hidden"].is_number_integer() )
                hidden += answer["hidden"].get<int>();
        }

        merged["hidden"] = hidden;

        // A vendor returning no matches partway through the search should not rebuild
        // the tree. An explicit filter change also refreshes the chooser's group labels.
        if( update && ( aRefilter || lastDone != done || lastResults != merged["results"] ) )
        {
            lastDone = done;
            auto notify = update;
            notify( merged, done );
            lastResults = std::move( merged["results"] );
        }
    }
};


void COLLAB_VENDOR_PARTS::CHOOSER_SEARCH::Search( const wxString& aServerUrl, const wxString& aToken,
                                                  const wxString& aQuery, const std::set<std::string>& aAssembly,
                                                  std::function<void( const nlohmann::json&, bool )> aUpdate )
{
    wxString query = aQuery;
    query.Trim().Trim( false );

    if( !m_state || m_state->query != query || m_state->server != aServerUrl || m_state->token != aToken )
    {
        m_state = std::make_shared<STATE>();
        m_state->server = aServerUrl;
        m_state->token = aToken;
        m_state->query = query;
    }

    auto state = m_state;
    state->assembly = aAssembly.size() == 3 ? std::set<std::string>{} : aAssembly;
    bool refilter = bool( state->update );
    state->update = std::move( aUpdate );
    state->refresh( refilter );
}


void COLLAB_VENDOR_PARTS::RememberRecent( const wxString& aServerUrl, const wxString& aToken,
                                          const nlohmann::json& aResult )
{
    wxString vendor = Text( aResult, "vendor" );
    wxString id = Text( aResult, "vendor_id" );

    if( aToken.IsEmpty() || vendor.IsEmpty() || id.IsEmpty() )
        return;

    nlohmann::json body = { { "vendor", vendor.ToStdString( wxConvUTF8 ) }, { "id", id.ToStdString( wxConvUTF8 ) } };

    std::thread(
            [=]()
            {
                COLLAB_REST::CallJson( aServerUrl, aToken, wxS( "POST" ), wxS( "/api/parts/recent" ), &body );
            } )
            .detach();
}


wxString COLLAB_VENDOR_PARTS::RecentSummary( const nlohmann::json& aAnswer )
{
    size_t count = Results( aAnswer ).size();

    if( count == 0 )
        return _( "Type to search LCSC, Mouser, DigiKey and Farnell; parts you place are listed here" );

    return wxString::Format( _( "Recently used: the %zu vendor parts you placed last" ), count );
}


wxString COLLAB_VENDOR_PARTS::ResultsSummary( const nlohmann::json& aAnswer, const wxString& aQuery )
{
    wxString errors;

    if( aAnswer.is_object() )
    {
        if( nlohmann::json errs = aAnswer.value( "errors", nlohmann::json::array() ); errs.is_array() )
        {
            for( const nlohmann::json& e : errs )
            {
                if( !Text( e, "message" ).IsEmpty() )
                    errors << wxS( "  " ) << Text( e, "message" );
            }
        }
    }

    size_t count = 0;

    for( const nlohmann::json& hit : Results( aAnswer ) )
        count += Key( hit ).empty() ? 0 : 1;

    int hidden = aAnswer.is_object() && aAnswer.contains( "hidden" ) && aAnswer["hidden"].is_number_integer()
                         ? aAnswer["hidden"].get<int>()
                         : 0;

    if( count == 0 && hidden > 0 )
    {
        return wxString::Format( _( "Nothing for \"%s\" comes with a symbol and footprint." ), aQuery )
               + errors;
    }

    if( count == 0 )
        return wxString::Format( _( "Nothing found for \"%s\"." ), aQuery ) + errors;

    return wxString::Format( _( "%zu parts for \"%s\"; one you place is kept in the project" ), count, aQuery )
           + errors;
}


wxString COLLAB_VENDOR_PARTS::ListingHtml( const nlohmann::json& aResult )
{
    auto field = [&]( const char* aKey ) -> nlohmann::json
    {
        return aResult.is_object() && aResult.contains( aKey ) ? aResult[aKey] : nlohmann::json();
    };

    nlohmann::json p = VENDOR_BOM::ListingPrice( field( "prices" ), field( "stock" ) );
    auto           text = [&]( const char* aKey )
    {
        return EscapeHTML( wxString::FromUTF8( p.value( aKey, std::string() ) ) );
    };

    wxString vendor = VendorName( aResult );
    wxString html;

    html << wxS( "<b>" ) << _( "Price:" ) << wxS( "</b> " );

    if( p["breaks"].empty() )
        html << _( "No price" );
    else
        html << wxString::Format( _( "%s each" ), text( "price_text" ) );

    if( !vendor.IsEmpty() )
        html << wxS( " " ) << wxString::Format( _( "at %s" ), EscapeHTML( vendor ) );

    html << wxS( "<br>" );

    if( p["breaks"].size() > 1 )
    {
        html << wxS( "<b>" ) << _( "Price breaks:" ) << wxS( "</b> " );
        int shown = 0;

        for( const nlohmann::json& b : p["breaks"] )
        {
            if( shown++ >= 10 )
                break;

            html << wxString::FromUTF8( VENDOR_BOM::Grouped( b["qty"].get<double>() ) ) << wxS( "+: " )
                 << EscapeHTML( wxString::FromUTF8( b["text"].get<std::string>() ) ) << wxS( " &nbsp; " );
        }

        html << wxS( "<br>" );
    }

    if( p["currency"].is_string() )
        html << wxS( "<b>" ) << _( "Currency:" ) << wxS( "</b> " ) << text( "currency" ) << wxS( "<br>" );

    html << wxS( "<b>" ) << _( "Stock:" ) << wxS( "</b> " ) << text( "stock_text" );

    nlohmann::json lead = field( "lead_weeks" );

    if( lead.is_number() && lead.get<double>() > 0 )
        html << wxS( " " ) << wxString::Format( _( "(lead time %s weeks)" ),
                                                wxString::FromUTF8( VENDOR_BOM::JsNum( lead.get<double>() ) ) );

    html << wxS( "<br>" );
    return html;
}


std::map<std::string, nlohmann::json>& COLLAB_VENDOR_PARTS::QuoteCache()
{
    static std::map<std::string, nlohmann::json> cache;
    return cache;
}


wxString COLLAB_VENDOR_PARTS::QuotedPriceHtml( const std::vector<std::pair<std::string, std::string>>& aFields,
                                               std::function<void()> aReady )
{
    static std::set<std::string> asking;

    const wxString server = COLLAB_SESSION::ServerUrl();
    const wxString token = COLLAB_AUTH::StoredToken( server );

    if( token.IsEmpty() )
        return wxEmptyString;

    nlohmann::json first = VENDOR_BOM::PriceChip( aFields, nlohmann::json(), 1 );

    if( first.value( "state", std::string() ) != "ask" )
        return wxEmptyString;

    std::string key = first["item"].dump();
    auto        line = wxS( "<b>" ) + _( "Price:" ) + wxS( "</b> " );

    if( auto it = QuoteCache().find( key ); it != QuoteCache().end() )
    {
        nlohmann::json c = VENDOR_BOM::PriceChip( aFields, it->second, 1 );
        wxString       html;

        if( c.contains( "unit" ) && c["unit"].is_number() )
        {
            html << line
                 << wxString::Format( _( "%s each" ),
                                      EscapeHTML( wxString::FromUTF8( VENDOR_BOM::MoneyText(
                                              c["unit"].get<double>(), c.value( "currency", std::string( "USD" ) ) ) ) ) );

            if( c.contains( "vendor_name" ) && c["vendor_name"].is_string() )
                html << wxS( " " ) << wxString::Format( _( "at %s" ),
                                                        EscapeHTML( wxString::FromUTF8( c["vendor_name"].get<std::string>() ) ) );

            html << wxS( "<br>" );
        }
        else
        {
            html << line << _( "No price" ) << wxS( "<br>" );
        }

        if( c.contains( "currency" ) && c["currency"].is_string() )
            html << wxS( "<b>" ) << _( "Currency:" ) << wxS( "</b> " )
                 << EscapeHTML( wxString::FromUTF8( c["currency"].get<std::string>() ) ) << wxS( "<br>" );

        html << wxS( "<b>" ) << _( "Stock:" ) << wxS( "</b> " );

        if( c.contains( "stock" ) && c["stock"].is_number() )
        {
            double n = c["stock"].get<double>();

            if( n <= 0 )
                html << _( "Out of stock" );
            else
                html << wxString::Format( _( "%s in stock" ), wxString::FromUTF8( VENDOR_BOM::Grouped( n ) ) );
        }
        else
        {
            html << _( "Stock unknown" );
        }

        return html + wxS( "<br>" );
    }

    if( !asking.insert( key ).second )
        return line + wxS( "<i>" ) + _( "Asking the distributors..." ) + wxS( "</i><br>" );

    nlohmann::json body = { { "items", nlohmann::json::array( { first["item"] } ) } };

    std::thread(
            [key, body, server, token, aReady]()
            {
                std::optional<nlohmann::json> r = COLLAB_REST::CallJson( server, token, wxS( "POST" ),
                                                                         wxS( "/api/parts/quote" ), &body );
                nlohmann::json line = r && r->contains( "lines" ) && !( *r )["lines"].empty()
                                              ? ( *r )["lines"][0]
                                              : nlohmann::json( { { "offers", nlohmann::json::array() } } );

                if( !wxTheApp )
                    return;

                wxTheApp->CallAfter(
                        [key, line, aReady]()
                        {
                            QuoteCache()[key] = line;
                            asking.erase( key );

                            if( aReady )
                                aReady();
                        } );
            } )
            .detach();

    return line + wxS( "<i>" ) + _( "Asking the distributors..." ) + wxS( "</i><br>" );
}


// ------------------------------------------------------------------ Show in Search

namespace
{
std::set<std::string> hiddenOf( const std::optional<nlohmann::json>& aAnswer )
{
    std::set<std::string> out;

    if( aAnswer && aAnswer->contains( "hidden" ) && ( *aAnswer )["hidden"].is_array() )
    {
        for( const nlohmann::json& s : ( *aAnswer )["hidden"] )
        {
            if( s.is_string() )
                out.insert( s.get<std::string>() );
        }
    }

    return out;
}


// One PUT at a time. While one is running, keep accepting clicks and save only the
// latest selection next. A new vendor search must not overtake the PUT enabling it.
void saveSources( const wxString& aServerUrl, const wxString& aToken )
{
    SOURCE_SETTINGS& prefs = sources();

    if( prefs.fetching || prefs.saving )
        return;

    if( prefs.hidden == prefs.confirmed )
    {
        prefs.changed = {};
        prefs.parent = nullptr;

        for( auto& retry : std::exchange( prefs.waiting, {} ) )
            retry();

        return;
    }

    prefs.saving = prefs.hidden;
    std::thread(
            [aServerUrl, aToken, sent = prefs.hidden]()
            {
                nlohmann::json          body = { { "hidden", sent } };
                COLLAB_REST::ERROR_INFO error;
                auto reply = COLLAB_REST::CallJson( aServerUrl, aToken, wxS( "PUT" ), wxS( "/api/parts/sources" ),
                                                    &body, &error );

                if( !wxTheApp )
                    return;

                wxTheApp->CallAfter(
                        [aServerUrl, aToken, sent, saved = bool( reply ), error]()
                        {
                            SOURCE_SETTINGS& state = sources();
                            state.saving.reset();

                            if( saved )
                                state.confirmed = sent;
                            else if( state.hidden == sent )
                            {
                                // An earlier failed PUT must not roll back any newer edits.
                                state.hidden = state.confirmed;
                                auto parent = state.parent;
                                auto changed = state.changed;

                                if( parent && changed )
                                    changed();

                                if( parent )
                                {
                                    DisplayErrorMessage( parent, _( "Could not change which sources part search shows." ),
                                                         COLLAB_REST::DescribeError( error ) );
                                }
                            }

                            saveSources( aServerUrl, aToken );
                        } );
            } )
            .detach();
}
} // namespace


const std::set<std::string>& COLLAB_VENDOR_PARTS::HiddenSources()
{
    return sources().hidden;
}


void COLLAB_VENDOR_PARTS::FetchHiddenSources( const wxString& aServerUrl, const wxString& aToken,
                                              std::function<void()> aChanged )
{
    SOURCE_SETTINGS& prefs = sources();

    if( aToken.IsEmpty() || prefs.saving )
        return;

    if( aChanged )
        prefs.loaded.push_back( std::move( aChanged ) );

    if( prefs.fetching )
        return;

    prefs.fetching = true;
    std::thread(
            [aServerUrl, aToken]()
            {
                auto reply = COLLAB_REST::CallJson( aServerUrl, aToken, wxS( "GET" ), wxS( "/api/parts/sources" ) );

                if( !wxTheApp )
                    return;

                wxTheApp->CallAfter(
                        [aServerUrl, aToken, reply]()
                        {
                            SOURCE_SETTINGS& state = sources();
                            state.fetching = false;
                            auto loaded = std::exchange( state.loaded, {} );

                            if( reply )
                            {
                                // Merge clicks made while the account settings were loading.
                                auto previous = state.hidden;
                                auto hidden = hiddenOf( reply );
                                auto sourcesBeforeLoad = std::exchange( state.confirmed, hidden );

                                for( const PART_SOURCE& source : PART_SOURCES )
                                {
                                    const char* id = source.id;

                                    if( previous.contains( id ) == sourcesBeforeLoad.contains( id ) )
                                        continue;

                                    if( previous.contains( id ) )
                                        hidden.insert( id );
                                    else
                                        hidden.erase( id );
                                }

                                if( !hasVendor( hidden ) )
                                {
                                    // A click could have hidden the last vendor before the
                                    // saved settings arrived. Keep unrelated edits intact.
                                    for( const PART_SOURCE& source : PART_SOURCES )
                                    {
                                        if( std::string_view( source.id ) != "kicad"
                                            && !state.confirmed.contains( source.id ) )
                                        {
                                            hidden.erase( source.id );
                                            break;
                                        }
                                    }
                                }

                                state.hidden = std::move( hidden );

                                if( previous != state.hidden )
                                {
                                    for( auto& changed : loaded )
                                        changed();
                                }
                            }

                            saveSources( aServerUrl, aToken );
                        } );
            } )
            .detach();
}


void COLLAB_VENDOR_PARTS::SetSourceShown( const std::string& aSource, bool aShown, wxWindow* aParent,
                                          const wxString& aServerUrl, const wxString& aToken,
                                          std::function<void()> aChanged )
{
    SOURCE_SETTINGS& prefs = sources();

    if( aToken.IsEmpty() || prefs.hidden.contains( aSource ) != aShown
        || std::none_of( std::begin( PART_SOURCES ), std::end( PART_SOURCES ),
                         [&]( const PART_SOURCE& s ) { return aSource == s.id; } ) )
    {
        return;
    }

    if( aShown )
        prefs.hidden.erase( aSource );
    else
    {
        prefs.hidden.insert( aSource );

        if( !hasVendor( prefs.hidden ) )
        {
            prefs.hidden.erase( aSource );
            DisplayErrorMessage( aParent, _( "Keep at least one vendor in part search." ) );
            return;
        }
    }

    prefs.parent = aParent;
    prefs.changed = aChanged;
    saveSources( aServerUrl, aToken );

    if( aChanged )
        aChanged();
}


wxString COLLAB_VENDOR_PARTS::VendorsGroupName()
{
    wxString names;

    for( const PART_SOURCE& s : PART_SOURCES )
    {
        if( std::string( s.id ) == "kicad" || sources().hidden.contains( s.id ) )
            continue;

        if( !names.IsEmpty() )
            names += wxS( ", " );

        names += wxString::FromUTF8( s.label );
    }

    return wxString::Format( _( "Vendors (%s)" ), names );
}


void COLLAB_VENDOR_PARTS::AppendShowInSearch( wxMenu& aMenu )
{
    wxMenu* sub = new wxMenu;

    for( size_t i = 0; i < std::size( PART_SOURCES ); ++i )
    {
        wxString label = std::string( PART_SOURCES[i].id ) == "kicad" ? _( "KiCad Libraries" )
                                                                       : wxString::FromUTF8( PART_SOURCES[i].label );
        wxMenuItem* item = sub->AppendCheckItem( SHOW_IN_SEARCH_ID + (int) i, label );
        item->Check( !sources().hidden.contains( PART_SOURCES[i].id ) );
    }

    aMenu.AppendSubMenu( sub, _( "Show in Search" ),
                         _( "Choose which libraries and vendors the choosers list (also on the web)" ) );
}


void COLLAB_VENDOR_PARTS::PickShowInSearch( int aId, wxWindow* aParent, const wxString& aServerUrl,
                                            const wxString& aToken, std::function<void()> aChanged )
{
    int i = aId - SHOW_IN_SEARCH_ID;

    if( i < 0 || i >= (int) std::size( PART_SOURCES ) || aToken.IsEmpty() )
        return;

    const char* id = PART_SOURCES[i].id;
    SetSourceShown( id, HiddenSources().contains( id ), aParent, aServerUrl, aToken, std::move( aChanged ) );
}
