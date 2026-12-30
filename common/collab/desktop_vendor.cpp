// This file is part of Junction, a KiCad fork. SPDX-License-Identifier: GPL-3.0-or-later

#include "desktop_vendor.h"

#include <collab/collab_rest.h>
#include <desktop_vendor_page.h>
#include <thread_pool.h>

#include <algorithm>
#include <cstddef>
#include <memory>
#include <regex>
#include <set>
#include <string_view>
#include <wx/app.h>
#include <wx/base64.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/sizer.h>
#include <wx/timer.h>
#include <wx/uri.h>
#include <wx/utils.h>
#include <wx/webview.h>

#if defined( __WXMSW__ ) && wxUSE_WEBVIEW_EDGE && __has_include( <WebView2.h> )
#include <WebView2.h>
#define JUNCTION_VENDOR_EDGE
#elif defined( __WXGTK__ )
#include <dlfcn.h>

struct _WebKitWebView;
struct _GCancellable;
struct _GObject;
struct _GAsyncResult;
#endif

using json = nlohmann::json;

#ifdef __WXMAC__
void DesktopVendorReply( void* aBackend, const char* aScript );
#endif

namespace
{

#ifdef __WXGTK__
// Use the same WebKitGTK that wxWidgets loaded, as in kiplatform/port/wxgtk/webview.cpp.
// The old entry point covers WebKitGTK before 2.40. Neither needs a script result callback.
void DesktopVendorReply( void* aBackend, const char* aScript )
{
    using CALLBACK_FN = void (*)( _GObject*, _GAsyncResult*, void* );
    using EVALUATE_FN = void (*)( _WebKitWebView*, const char*, std::ptrdiff_t, const char*,
                                  const char*, _GCancellable*, CALLBACK_FN, void* );
    using RUN_FN = void (*)( _WebKitWebView*, const char*, _GCancellable*, CALLBACK_FN, void* );
    static auto evaluate = reinterpret_cast<EVALUATE_FN>(
            dlsym( RTLD_DEFAULT, "webkit_web_view_evaluate_javascript" ) );
    static auto run = reinterpret_cast<RUN_FN>( dlsym( RTLD_DEFAULT, "webkit_web_view_run_javascript" ) );
    auto* view = static_cast<_WebKitWebView*>( aBackend );

    if( evaluate )
        evaluate( view, aScript, -1, nullptr, nullptr, nullptr, nullptr, nullptr );
    else if( run )
        run( view, aScript, nullptr, nullptr, nullptr );
}
#endif

std::string utf8( const wxString& aText )
{
    return aText.ToStdString( wxConvUTF8 );
}


bool validText( const json& aValue )
{
    return aValue.is_string() && !aValue.get_ref<const std::string&>().empty()
           && aValue.get_ref<const std::string&>().find( '\0' ) == std::string::npos;
}


bool supplierFields( const json& aFields )
{
    static const std::set<std::string> allowedFields = {
        "MPN", "Manufacturer", "LCSC", "DigiKey", "Mouser", "Farnell", VENDOR_BOM::CHOICES_FIELD
    };

    if( !aFields.is_object() || aFields.empty() )
        return false;

    for( const auto& [key, value] : aFields.items() )
    {
        if( !allowedFields.contains( key ) || !validText( value ) )
            return false;
    }

    return true;
}


bool placeable( const json& aPart )
{
    if( !aPart.contains( "fields" ) || !supplierFields( aPart.at( "fields" ) ) || !aPart.contains( "cad" ) )
        return false;

    const json& cad = aPart.at( "cad" );

    if( !cad.is_object() )
        return false;

    // InstallFootprint uses the item name as a filename inside the project.
    if( cad.contains( "footprint" ) && !cad.at( "footprint" ).is_null() )
    {
        const json& fp = cad.at( "footprint" );

        if( !fp.contains( "fpid" ) || !validText( fp.at( "fpid" ) ) )
            return false;

        const std::string& id = fp.at( "fpid" ).get_ref<const std::string&>();
        size_t             colon = id.find( ':' );

        if( colon == std::string::npos || colon == 0 || colon + 1 == id.size()
            || id.find( ':', colon + 1 ) != std::string::npos || id.find_first_of( "/\\\r\n" ) != std::string::npos )
            return false;
    }

    return true;
}


// Only the method/path pairs used by parts/api.ts and library/shown-sources.ts. Never forward
// arbitrary URLs or keys, and keep escaped characters confined to the query string.
bool allowed( const std::string& aOp, const std::string& aMethod, const std::string& aPath )
{
    if( std::any_of( aPath.begin(), aPath.end(),
                     []( unsigned char c ) { return c <= ' ' || c >= 127 || c == '#' || c == '\\'; } ) )
        return false;

    const std::string route = aPath.substr( 0, aPath.find( '?' ) );

    if( aOp == "photo" )
        return route == "/api/parts/image";

    if( aOp == "open" )
    {
        static const std::regex zip( R"(/api/libraries/[a-zA-Z0-9_-]+/export\.zip)" );
        return route == "/api/parts/model.step" || std::regex_match( route, zip );
    }

    static const std::regex library( "/api/libraries/[a-zA-Z0-9_-]+" );
    static const std::regex add( "/api/libraries/[a-zA-Z0-9_-]+/(items|refresh)" );
    static const std::regex item( "/api/libraries/[a-zA-Z0-9_-]+/items/[a-zA-Z0-9_-]+" );

    if( aMethod == "GET" )
        return route == "/api/parts/vendors" || route == "/api/parts/search"
               || route == "/api/parts/recent" || route == "/api/parts/part" || route == "/api/parts/sources"
               || route == "/api/libraries" || std::regex_match( route, library );

    if( aMethod == "POST" )
        return route == "/api/parts/recent" || route == "/api/parts/quote"
               || route == "/api/parts/status" || route == "/api/libraries"
               || std::regex_match( route, add );

    if( aMethod == "PUT" )
        return route == "/api/parts/cad" || route == "/api/parts/sources";

    if( aMethod == "DELETE" && route == "/api/parts/recent" )
        return true;

    return ( aMethod == "PATCH" || aMethod == "DELETE" )
           && ( std::regex_match( route, library ) || std::regex_match( route, item ) );
}


// Match the raster formats served by parts::vendors::fetch_image. No executable image formats.
wxString photoUri( const std::string& aBytes )
{
    std::string_view bytes( aBytes );
    wxString         type;

    if( bytes.starts_with( "\xff\xd8\xff" ) )
        type = wxS( "jpeg" );
    else if( bytes.starts_with( "\x89PNG" ) )
        type = wxS( "png" );
    else if( bytes.starts_with( "GIF8" ) )
        type = wxS( "gif" );
    else if( bytes.size() >= 12 && bytes.starts_with( "RIFF" ) && bytes.substr( 8, 4 ) == "WEBP" )
        type = wxS( "webp" );
    else
        return {};

    return wxS( "data:image/" ) + type + wxS( ";base64," ) + wxBase64Encode( bytes.data(), bytes.size() );
}


// Collect groups parts into lines. Keep the individual members too, including each occurrence
// of a repeated sheet, so that one changed member cannot be overwritten by a stale review.
using SNAPSHOT = std::map<std::string, json>;

SNAPSHOT snapshot( const std::vector<VENDOR_BOM::BOM_PART>& aParts )
{
    SNAPSHOT items;

    for( const auto& p : aParts )
    {
        if( p.sheet.empty() )
            items[p.id].push_back( { p.ref, p.value, p.footprint, p.fields, p.symbol } );
    }

    return items;
}


class VENDOR_DIALOG : public wxDialog
{
public:
    VENDOR_DIALOG( wxWindow* aParent, const VENDOR_HOST& aHost, bool aLibraries,
                   const wxString& aServer, const wxString& aToken ) :
            wxDialog( aParent, wxID_ANY, _( "Vendor Parts" ), wxDefaultPosition, wxDefaultSize,
                      wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
            m_host( aHost ), m_libraries( aLibraries ), m_server( aServer ), m_token( aToken )
    {}

    bool Run();

private:
    json collect();
    void dispatch( const json& aMessage );
    void reply( const json& aId, const json& aValue, const wxString& aError = {} );
    void request( const json& aId, const std::string& aOp, const std::string& aMethod,
                  const std::string& aPath, const json& aBody );
    void save( const json& aId, wxString aName, const wxString& aFilter, const std::string& aBytes );

    const VENDOR_HOST& m_host;
    bool               m_libraries;
    wxString           m_server;
    wxString           m_token;
    wxWebView*         m_view = nullptr;
    SNAPSHOT           m_reviewed;
    std::set<std::string> m_ids;
    bool               m_initialized = false;
    bool               m_ready = false;
    bool               m_highlighted = false;
    bool               m_placing = false;
    std::shared_ptr<int> m_alive = std::make_shared<int>( 0 );
};


bool VENDOR_DIALOG::Run()
{
    wxString backend;

#if defined( JUNCTION_VENDOR_EDGE )
    backend = wxWebViewBackendEdge;
#elif defined( __WXMAC__ ) || defined( __WXGTK__ )
    backend = wxWebViewBackendDefault;
#else
    // In particular, a Windows build with only the legacy IE backend uses the native dialogs.
    return false;
#endif

    if( !wxWebView::IsBackendAvailable( backend ) )
        return false;

    m_view = wxWebView::New( this, wxID_ANY, wxS( "about:blank" ), wxDefaultPosition, wxDefaultSize, backend );

    if( !m_view )
        return false;

    m_view->EnableContextMenu( false );
    m_view->EnableAccessToDevTools( false );
    m_view->Bind( wxEVT_WEBVIEW_NAVIGATING,
                  []( wxWebViewEvent& e )
                  {
                      if( !e.GetURL().empty() && e.GetURL() != wxS( "about:blank" ) )
                          e.Veto();
                  } );
    m_view->Bind( wxEVT_WEBVIEW_NEWWINDOW, []( wxWebViewEvent& e ) { e.Veto(); } );
    m_view->Bind( wxEVT_WEBVIEW_SCRIPT_MESSAGE_RECEIVED,
                  [this]( wxWebViewEvent& e )
                  {
                      // Defer native dialogs and closing until after WebKit returns from the message.
                      CallAfter( [this, text = e.GetString()]()
                      {
                          if( !IsModal() )
                              return;

                          json msg = json::parse( utf8( text ), nullptr, false );

                          if( !msg.is_object() || !msg.contains( "id" )
                              || !( msg["id"].is_number_integer() || validText( msg["id"] ) ) )
                              return;

                          try
                          {
                              dispatch( msg );
                          }
                          catch( const json::exception& )
                          {
                              reply( msg["id"], nullptr, _( "Invalid vendor request." ) );
                          }
                      } );
                  } );

    // Register before ShowModal: WebKit can run a nested yield when installing the handler.
    if( !m_view->AddScriptMessageHandler( wxS( "junction" ) ) )
        return false;

    auto* layout = new wxBoxSizer( wxVERTICAL );
    layout->Add( m_view, 1, wxEXPAND );
    SetSizer( layout );
    SetMinSize( FromDIP( wxSize( 650, 420 ) ) );
    SetSize( FromDIP( wxSize( 1120, 760 ) ) );
    CentreOnParent();

    std::string html;

    for( const char* chunk : DESKTOP_VENDOR_HTML )
        html += chunk;

    m_view->SetPage( wxString::FromUTF8( html ), wxS( "about:blank" ) );

    // Receiving init proves only one direction of the bridge. Wait until the page has
    // received the reply and opened the dialog before giving up the native fallback.
    wxTimer startup;
    startup.Bind( wxEVT_TIMER, [this]( wxTimerEvent& )
                  {
                      if( !m_ready && IsModal() )
                          EndModal( wxID_RETRY );
                  } );
    startup.StartOnce( 10000 );
    int result = ShowModal();
    m_alive.reset();

    if( m_host.show && m_highlighted )
        m_host.show( {} );

    return result != wxID_RETRY;
}


json VENDOR_DIALOG::collect()
{
    auto parts = m_host.parts ? m_host.parts() : std::vector<VENDOR_BOM::BOM_PART>();
    json lines = VENDOR_BOM::Collect( parts, m_host.isSch );
    m_reviewed = snapshot( parts );
    m_ids.clear();

    for( const json& line : lines )
    {
        for( const json& id : line.at( "ids" ) )
            m_ids.insert( id.get<std::string>() );
    }

    return lines;
}


void VENDOR_DIALOG::reply( const json& aId, const json& aValue, const wxString& aError )
{
    if( !IsModal() )
        return;

    // Decode as JSON, never as script or an object literal, including keys from vendor data.
    json args = json::array( { aId, aValue, aError.empty() ? json( nullptr ) : json( utf8( aError ) ) } );
    std::string encoded = args.dump( -1, ' ', true, json::error_handler_t::replace );
    void* backend = m_view->GetNativeBackend();

    if( !backend )
        return;

    // wxWebView::RunScriptAsync wraps its input in eval(), disallowed by this page's CSP.
#if defined( JUNCTION_VENDOR_EDGE )
    static_cast<ICoreWebView2*>( backend )->PostWebMessageAsJson( wxString::FromUTF8( encoded ).wc_str() );
#elif defined( __WXMAC__ ) || defined( __WXGTK__ )
    std::string script = "window.junctionReply(...JSON.parse(" + json( encoded ).dump() + "));";
    DesktopVendorReply( backend, script.c_str() );
#endif
}


void VENDOR_DIALOG::dispatch( const json& aMessage )
{
    const json& id = aMessage.at( "id" );
    std::string op = aMessage.at( "op" ).get<std::string>();

    if( op == "init" )
    {
        m_initialized = true;
        reply( id, { { "tab", m_libraries ? "libraries" : "bom" },
                     { "projectId", utf8( m_host.projectId ) }, { "projectName", utf8( m_host.projectName ) },
                     { "isSch", m_host.isSch }, { "what", utf8( m_host.what ) },
                     { "signedIn", !m_token.empty() }, { "lines", collect() } } );
    }
    else if( op == "close" )
    {
        EndModal( wxID_CANCEL );
    }
    else if( !m_initialized )
    {
        reply( id, nullptr, _( "The dialog is not ready." ) );
    }
    else if( op == "ready" )
    {
        m_ready = true;
        reply( id, true );
    }
    else if( op == "bom" )
    {
        reply( id, collect() );
    }
    else if( op == "show" )
    {
        auto ids = aMessage.at( "ids" ).get<std::vector<std::string>>();

        if( !std::all_of( ids.begin(), ids.end(), [this]( const auto& key ) { return m_ids.contains( key ); } ) )
            return reply( id, nullptr, _( "Unknown part." ) );

        m_highlighted = !ids.empty();

        if( m_host.show )
            m_host.show( ids );

        reply( id, true );
    }
    else if( op == "assign" )
    {
        const json& batch = aMessage.at( "batch" );
        auto        fields = VENDOR_HOST::BatchFields( batch );

        if( fields.empty() || !m_host.assignBatch || !m_host.parts )
            return reply( id, nullptr, _( "Invalid part assignment." ) );

        SNAPSHOT now = snapshot( m_host.parts() );

        for( const auto& [key, values] : fields )
        {
            if( !m_ids.contains( key ) || !now.contains( key ) || now.at( key ) != m_reviewed.at( key ) )
                return reply( id, nullptr, _( "The BOM changed. Refresh it and review the parts again." ) );
        }

        if( !m_host.assignBatch( batch, wxString::FromUTF8( aMessage.value( "label", "Assign Part" ) ) ) )
            return reply( id, nullptr, _( "The selected parts could not be updated." ) );

        reply( id, true );
    }
    else if( op == "place" )
    {
        const json& part = aMessage.at( "part" );

        if( m_token.empty() || !m_host.place || m_placing || !validText( part.at( "vendor" ) )
            || !validText( part.at( "vendor_id" ) ) )
            return reply( id, nullptr, _( "Could not place this part." ) );

        // Only take the part identity from the web view. Fetch the drawings for the actual
        // project library, which may have a different nickname from the selected online list.
        m_placing = true;
        request( id, op, "GET", {}, { { "vendor", part.at( "vendor" ) }, { "id", part.at( "vendor_id" ) } } );
    }
    else if( op == "save" )
    {
        wxString name = wxString::FromUTF8( aMessage.at( "name" ).get<std::string>() );

        for( wxUniChar ch : wxString( wxS( "/\\:*?\"<>|" ) ) )
            name.Replace( wxString( ch ), wxS( "_" ) );

        if( !name.Lower().EndsWith( wxS( ".csv" ) ) )
            name += wxS( ".csv" );

        save( id, name, _( "CSV files (*.csv)|*.csv" ), aMessage.at( "text" ).get_ref<const std::string&>() );
    }
    else if( op == "request" || op == "photo" || op == "open" )
    {
        std::string path = aMessage.at( op == "open" ? "url" : "path" ).get<std::string>();

        if( op == "open" && path.starts_with( "https://" ) && path.find_first_of( "\r\n\0", 0, 3 ) == std::string::npos )
        {
            wxString url = wxString::FromUTF8( path );
            wxURI    uri( url );

            if( uri.GetServer().empty() || !uri.GetUserInfo().empty() || !wxLaunchDefaultBrowser( url ) )
                return reply( id, nullptr, _( "Could not open that address." ) );

            return reply( id, true );
        }

        if( m_token.empty() )
            return reply( id, nullptr, _( "Sign in to use vendor parts." ) );

        std::string method = op == "request" ? aMessage.at( "method" ).get<std::string>() : "GET";

        if( !allowed( op, method, path ) )
            return reply( id, nullptr, _( "That vendor request is not allowed." ) );

        request( id, op, method, path, aMessage.value( "body", json( nullptr ) ) );
    }
    else
    {
        reply( id, nullptr, _( "Unknown vendor request." ) );
    }
}


void VENDOR_DIALOG::save( const json& aId, wxString aName, const wxString& aFilter, const std::string& aBytes )
{
    wxFileDialog dialog( this, _( "Save As" ), wxEmptyString, aName, aFilter, wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dialog.ShowModal() != wxID_OK )
        return reply( aId, false );

    wxFFile file( dialog.GetPath(), wxS( "wb" ) );

    if( !file.IsOpened() || file.Write( aBytes.data(), aBytes.size() ) != aBytes.size() || !file.Close() )
        return reply( aId, nullptr, _( "Could not save the file." ) );

    reply( aId, true );
}


void VENDOR_DIALOG::request( const json& aId, const std::string& aOp, const std::string& aMethod,
                             const std::string& aPath, const json& aBody )
{
    // Keep credentials in the worker. The web page sees only the result.
    // Only touch the dialog on the UI thread and only while its modal session is alive.
    std::weak_ptr<int> alive = m_alive;

    GetKiCadThreadPool().detach_task(
            [this, alive, server = m_server, token = m_token, library = m_host.projectLibrary,
             aId, aOp, aMethod, aPath, aBody]()
            {
                if( alive.expired() )
                    return;

                COLLAB_REST::ERROR_INFO error;
                std::optional<json>     result;
                std::optional<std::string> bytes;
                wxString path = wxString::FromUTF8( aPath );

                try
                {
                    if( aOp == "place" )
                    {
                        wxString vendor = wxString::FromUTF8( aBody.at( "vendor" ).get<std::string>() );
                        wxString id = wxString::FromUTF8( aBody.at( "id" ).get<std::string>() );
                        result = COLLAB_REST::GetPart( server, token, vendor, id, library, &error );

                        if( result && ( !placeable( *result ) || result->at( "vendor" ) != aBody.at( "vendor" )
                                        || result->at( "vendor_id" ) != aBody.at( "id" ) ) )
                        {
                            result.reset();
                            error.message = _( "The vendor returned invalid part data." );
                        }
                    }
                    else if( aOp == "request" )
                    {
                        result = COLLAB_REST::CallJson( server, token, wxString::FromUTF8( aMethod ), path,
                                                        aBody.is_null() ? nullptr : &aBody, &error );
                    }
                    else
                    {
                        bytes = COLLAB_REST::DownloadBytes( server, token, path, &error );

                        if( aOp == "photo" && bytes )
                        {
                            wxString uri = photoUri( *bytes );
                            bytes.reset();

                            if( uri.empty() )
                                error.message = _( "Unsupported product photo." );
                            else
                                result = utf8( uri );
                        }
                    }
                }
                catch( const std::exception& )
                {
                    result.reset();
                    bytes.reset();
                    error.message = _( "The vendor request failed." );
                }

                if( alive.expired() || !wxTheApp )
                    return;

                wxTheApp->CallAfter(
                        [this, alive, aId, aOp, path, error, result = std::move( result ), bytes = std::move( bytes )]()
                        {
                            if( alive.expired() || !IsModal() )
                                return;

                            if( aOp == "place" )
                            {
                                m_placing = false;
                                wxString reason;

                                if( !result )
                                    return reply( aId, nullptr, COLLAB_REST::DescribeError( error ) );

                                if( !m_host.place( *result, m_host.projectLibrary, reason ) )
                                    return reply( aId, nullptr, reason.empty() ? _( "Could not place this part." ) : reason );

                                EndModal( wxID_OK );
                            }
                            else if( result )
                                reply( aId, *result );
                            else if( !bytes )
                                reply( aId, nullptr, COLLAB_REST::DescribeError( error ) );
                            else if( path.StartsWith( wxS( "/api/libraries/" ) ) )
                                save( aId, wxS( "Library.zip" ), _( "Zip files (*.zip)|*.zip" ), *bytes );
                            else
                                save( aId, wxS( "Model.step" ), _( "STEP files (*.step)|*.step" ), *bytes );
                        } );
            } );
}

} // namespace


std::map<std::string, json> VENDOR_HOST::BatchFields( const json& aBatch )
{
    std::map<std::string, json> out;

    if( !aBatch.is_array() )
        return {};

    for( const auto& entry : aBatch )
    {
        if( !entry.contains( "ids" ) || !entry.contains( "fields" ) )
            return {};

        const json& ids = entry.at( "ids" );
        const json& fields = entry.at( "fields" );

        if( !ids.is_array() || ids.empty() || !supplierFields( fields ) )
            return {};

        for( const json& id : ids )
        {
            if( !validText( id ) )
                return {};

            auto [it, inserted] = out.emplace( id.get<std::string>(), fields );

            if( !inserted && it->second != fields )
                return {};
        }
    }

    return out;
}


bool ShowDesktopVendorDialog( wxWindow* aParent, const VENDOR_HOST& aHost, bool aLibraries,
                              const wxString& aServer, const wxString& aToken )
{
    VENDOR_DIALOG dialog( aParent, aHost, aLibraries, aServer, aToken );
    return dialog.Run();
}
