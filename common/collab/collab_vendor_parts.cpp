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
#include <confirm.h>
#include <set>
#include <thread>


namespace
{
// Show in Search (below): the sources this person turned off
std::set<std::string>& hiddenSources();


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

    // The web chooser's "Searching Vendors..." row, above the parts that have come in so far.
    // Its search term is the search text itself, so the tree's filter keeps it; it names no part
    // (RowOf gives -1).
    if( aSearching && !aQuery.IsEmpty() )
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


void COLLAB_VENDOR_PARTS::SearchAllVendors( const wxString& aServerUrl, const wxString& aToken, const wxString& aQuery,
                                            std::function<void( const nlohmann::json&, bool )> aUpdate )
{
    wxString trimmed = aQuery;
    trimmed.Trim().Trim( false );

    // An LCSC number names one LCSC part: the others' keyword search would only find noise
    bool lcscNumber = trimmed.length() >= 2 && ( trimmed[0] == 'C' || trimmed[0] == 'c' )
                      && trimmed.Mid( 1 ).IsNumber();

    std::vector<wxString> vendors = lcscNumber ? std::vector<wxString>{ wxS( "lcsc" ) }
                                               : std::vector<wxString>{ wxS( "lcsc" ), wxS( "mouser" ),
                                                                        wxS( "digikey" ), wxS( "farnell" ) };

    // The vendors turned off in Show in Search are not asked (the server leaves them out too)
    std::erase_if( vendors,
                   []( const wxString& v )
                   {
                       return hiddenSources().contains( v.ToStdString() );
                   } );

    if( vendors.empty() )
    {
        aUpdate( nlohmann::json( { { "results", nlohmann::json::array() },
                                   { "errors", nlohmann::json::array() },
                                   { "hidden", 0 } } ),
                 true );
        return;
    }

    struct STATE
    {
        std::vector<nlohmann::json> answers;
        size_t                      left = 0;
    };

    // Only touched on the main thread (CallAfter)
    auto state = std::make_shared<STATE>();
    state->answers.resize( vendors.size(), nlohmann::json::object() );
    state->left = vendors.size();

    for( size_t i = 0; i < vendors.size(); ++i )
    {
        wxString vendor = vendors[i];

        std::thread(
                [=]()
                {
                    COLLAB_REST::ERROR_INFO       error;
                    std::optional<nlohmann::json> answer =
                            COLLAB_REST::SearchParts( aServerUrl, aToken, trimmed, 25, &error, vendor );

                    nlohmann::json got = answer ? *answer : nlohmann::json::object();

                    if( !answer )
                    {
                        got["results"] = nlohmann::json::array();
                        got["errors"] = nlohmann::json::array(
                                { { { "vendor", vendor.ToStdString( wxConvUTF8 ) },
                                    { "message", COLLAB_REST::DescribeError( error ).ToStdString( wxConvUTF8 ) } } } );
                    }

                    wxTheApp->CallAfter(
                            [=]()
                            {
                                state->answers[i] = got;
                                state->left--;

                                nlohmann::json merged = { { "results", nlohmann::json::array() },
                                                          { "errors", nlohmann::json::array() },
                                                          { "hidden", 0 } };
                                int hidden = 0;

                                for( const nlohmann::json& a : state->answers )
                                {
                                    for( const nlohmann::json& hit : Results( a ) )
                                        merged["results"].push_back( hit );

                                    if( a.contains( "errors" ) && a["errors"].is_array() )
                                    {
                                        // A vendor this server has no key for is simply not asked
                                        for( const nlohmann::json& e : a["errors"] )
                                        {
                                            if( Text( e, "code" ) != wxS( "vendor_not_configured" ) )
                                                merged["errors"].push_back( e );
                                        }
                                    }

                                    if( a.contains( "hidden" ) && a["hidden"].is_number_integer() )
                                        hidden += a["hidden"].get<int>();
                                }

                                merged["hidden"] = hidden;
                                aUpdate( merged, state->left == 0 );
                            } );
                } )
                .detach();
    }
}


void COLLAB_VENDOR_PARTS::FetchRecent( const wxString& aServerUrl, const wxString& aToken,
                                       std::function<void( const std::optional<nlohmann::json>& )> aDone )
{
    std::thread(
            [=]()
            {
                std::optional<nlohmann::json> answer =
                        COLLAB_REST::CallJson( aServerUrl, aToken, wxS( "GET" ), wxS( "/api/parts/recent?limit=20" ) );

                wxTheApp->CallAfter(
                        [=]()
                        {
                            // Parts of a vendor turned off in Show in Search stay out of the list
                            std::optional<nlohmann::json> shown = answer;

                            if( shown && shown->contains( "results" ) && ( *shown )["results"].is_array() )
                            {
                                nlohmann::json kept = nlohmann::json::array();

                                for( const nlohmann::json& hit : ( *shown )["results"] )
                                {
                                    if( !hiddenSources().contains( Text( hit, "vendor" ).ToStdString() ) )
                                        kept.push_back( hit );
                                }

                                ( *shown )["results"] = kept;
                            }

                            aDone( shown );
                        } );
            } )
            .detach();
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
struct PART_SOURCE
{
    const char* id;
    const char* label;
};

// The order the menus list them (src/parts/sources.rs, web library/shown-sources.ts)
const PART_SOURCE PART_SOURCES[] = { { "kicad", "KiCad Libraries" }, { "lcsc", "LCSC" }, { "mouser", "Mouser" },
                                     { "digikey", "DigiKey" },       { "farnell", "Farnell" } };

constexpr int SHOW_IN_SEARCH_ID = wxID_HIGHEST + 7100;

std::set<std::string>& hiddenSources()
{
    static std::set<std::string> hidden;
    return hidden;
}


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
} // namespace


const std::set<std::string>& COLLAB_VENDOR_PARTS::HiddenSources()
{
    return hiddenSources();
}


void COLLAB_VENDOR_PARTS::FetchHiddenSources( const wxString& aServerUrl, const wxString& aToken,
                                              std::function<void()> aChanged )
{
    if( aToken.IsEmpty() )
        return;

    std::thread(
            [aServerUrl, aToken, aChanged]()
            {
                std::optional<nlohmann::json> r =
                        COLLAB_REST::CallJson( aServerUrl, aToken, wxS( "GET" ), wxS( "/api/parts/sources" ), nullptr );

                if( !r || !wxTheApp )
                    return;

                std::set<std::string> hidden = hiddenOf( r );

                wxTheApp->CallAfter(
                        [hidden, aChanged]()
                        {
                            if( hidden == hiddenSources() )
                                return;

                            hiddenSources() = hidden;

                            if( aChanged )
                                aChanged();
                        } );
            } )
            .detach();
}


wxString COLLAB_VENDOR_PARTS::VendorsGroupName()
{
    wxString names;

    for( const PART_SOURCE& s : PART_SOURCES )
    {
        if( std::string( s.id ) == "kicad" || hiddenSources().contains( s.id ) )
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
        item->Check( !hiddenSources().contains( PART_SOURCES[i].id ) );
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

    std::set<std::string> next = hiddenSources();
    std::string           id = PART_SOURCES[i].id;

    if( next.contains( id ) )
        next.erase( id );
    else
        next.insert( id );

    nlohmann::json body = { { "hidden", nlohmann::json::array() } };

    for( const std::string& s : next )
        body["hidden"].push_back( s );

    COLLAB_REST::ERROR_INFO       error;
    std::optional<nlohmann::json> r;

    {
        wxBusyCursor busy;
        r = COLLAB_REST::CallJson( aServerUrl, aToken, wxS( "PUT" ), wxS( "/api/parts/sources" ), &body, &error );
    }

    if( !r )
    {
        DisplayErrorMessage( aParent, _( "Could not change which sources part search shows." ),
                             COLLAB_REST::DescribeError( error ) );
        return;
    }

    hiddenSources() = hiddenOf( r );

    if( aChanged )
        aChanged();
}
