/*
 * This program source code file is part of Junction, a KiCad fork.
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

#include <collab/dialog_vendor_bom.h>
#include "desktop_vendor.h"

#include <algorithm>
#include <cmath>
#include <set>

#include <collab/collab_auth.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
#include <wx/button.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/progdlg.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/spinctrl.h>
#include <wx/stattext.h>
#include <wx/textdlg.h>
#include <wx/utils.h>

using json = nlohmann::json;

namespace
{

wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}

std::string s8( const wxString& s )
{
    return std::string( s.ToUTF8() );
}

std::string str( const json& j, const char* k )
{
    if( !j.is_object() )
        return std::string();

    auto it = j.find( k );
    return it != j.end() && it->is_string() ? it->get<std::string>() : std::string();
}

std::vector<std::string> strings( const json& j )
{
    std::vector<std::string> out;

    if( j.is_array() )
    {
        for( const json& s : j )
        {
            if( s.is_string() )
                out.push_back( s.get<std::string>() );
        }
    }

    return out;
}

/// "$0.0125", "€12.50": as the web BOM writes money (Intl, en-US, at most four decimals under one)
wxString money( double n, const std::string& aCurrency )
{
    std::string cur = aCurrency.empty() ? "USD" : aCurrency;
    std::string t = VENDOR_BOM::ToFixed( std::fabs( n ), n < 1 ? 4 : 2 );
    size_t      dot = t.find( '.' );

    while( t.size() > dot + 3 && t.back() == '0' )
        t.pop_back();

    std::string whole = VENDOR_BOM::Grouped( std::floor( std::stod( t.substr( 0, dot ) ) ) );
    std::string sym = cur == "USD" ? "$" : cur == "EUR" ? "\xE2\x82\xAC" : cur == "GBP" ? "\xC2\xA3"
                    : cur == "JPY" || cur == "CNY" ? "\xC2\xA5" : cur + "\xC2\xA0";
    return u8( ( n < 0 ? "-" : "" ) + sym + whole + t.substr( dot ) );
}

wxString stockText( double n )
{
    if( n >= 1e6 )
        return wxString::Format( wxS( "%.1fM" ), n / 1e6 );

    if( n >= 1e4 )
        return wxString::Format( wxS( "%.0fk" ), std::round( n / 1000 ) );

    return u8( VENDOR_BOM::Grouped( n ) );
}

/// "R1-R4, R7": references as the web BOM shortens them
wxString refList( const std::vector<std::string>& refs )
{
    wxString out;

    for( size_t i = 0; i < refs.size() && i < 12; i++ )
        out << ( i ? wxS( ", " ) : wxS( "" ) ) << u8( refs[i] );

    if( refs.size() > 12 )
        out << wxString::Format( _( " and %d more" ), (int) refs.size() - 12 );

    return out;
}

std::string sanitize( const wxString& aName )
{
    std::string s = s8( aName.IsEmpty() ? wxString( wxS( "bom" ) ) : aName ), out;

    for( char c : s )
        out += ( std::isalnum( (unsigned char) c ) || c == '.' || c == '-' || c == '_' ) ? c : '_';

    return out;
}

void autosize( wxListCtrl* aList )
{
    for( int c = 0; c < aList->GetColumnCount(); c++ )
    {
        if( aList->GetItemCount() )
            aList->SetColumnWidth( c, wxLIST_AUTOSIZE_USEHEADER );
    }
}


/// The hits of a vendor search, ranked as alternates (or as they came) with Use / Add as Choice buttons.
class DIALOG_PICK_PART : public DIALOG_SHIM
{
public:
    enum RESULT { CANCEL, USE, CHOICE };

    DIALOG_PICK_PART( wxWindow* aParent, const wxString& aTitle, const wxString& aIntro, const json& aRows,
                      double aNeed, bool aOfferChoice ) :
            DIALOG_SHIM( aParent, wxID_ANY, aTitle, wxDefaultPosition, wxDefaultSize,
                         wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
            m_rows( aRows )
    {
        wxBoxSizer*   outer = new wxBoxSizer( wxVERTICAL );
        wxStaticText* intro = new wxStaticText( this, wxID_ANY, aIntro );
        intro->Wrap( FromDIP( 760 ) );
        outer->Add( intro, 0, wxALL, 8 );

        m_list = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 780 ), FromDIP( 300 ) ),
                                 wxLC_REPORT | wxLC_SINGLE_SEL );

        for( const wxString& h : { _( "Part" ), _( "Vendor" ), _( "Package" ), _( "Status" ), _( "Stock" ), _( "Each" ),
                                   _( "Why" ) } )
        {
            m_list->AppendColumn( h );
        }

        for( const json& p : m_rows )
        {
            json        h = VENDOR_BOM::PartHealth( p, aNeed );
            json        pr = VENDOR_BOM::PriceAt( p.value( "prices", json::array() ), aNeed );
            std::string mpn = str( p, "mpn" ).empty() ? str( p, "vendor_id" ) : str( p, "mpn" );
            long        k = m_list->InsertItem( m_list->GetItemCount(), u8( mpn ) );
            m_list->SetItem( k, 1, u8( str( p, "vendor_name" ) + " " + str( p, "vendor_id" ) ) );
            m_list->SetItem( k, 2, u8( str( p, "package" ) ) );
            m_list->SetItem( k, 3, h["label"].get<std::string>().empty() ? _( "Active" ) : u8( h["label"] ) );
            m_list->SetItem( k, 4, p["stock"].is_number() ? stockText( p["stock"].get<double>() ) : wxString() );
            m_list->SetItem( k, 5, pr.is_null() ? wxString() : money( pr["price"].get<double>(), str( pr, "currency" ) ) );
            m_list->SetItem( k, 6, u8( str( p, "why" ) ) );
        }

        autosize( m_list );
        outer->Add( m_list, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

        wxBoxSizer* row = new wxBoxSizer( wxHORIZONTAL );
        m_use = new wxButton( this, wxID_ANY, aOfferChoice ? _( "Use" ) : _( "Assign" ) );
        row->Add( m_use, 0, wxRIGHT, 4 );

        if( aOfferChoice )
        {
            m_choice = new wxButton( this, wxID_ANY, _( "Add as Choice" ) );
            m_choice->SetToolTip( _( "Add to the Part Choices field as an approved alternate" ) );
            row->Add( m_choice, 0, wxRIGHT, 4 );
            m_choice->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { finish( CHOICE ); } );
        }

        row->AddStretchSpacer();
        row->Add( new wxButton( this, wxID_CANCEL, _( "Cancel" ) ), 0 );
        outer->Add( row, 0, wxEXPAND | wxALL, 8 );
        m_use->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { finish( USE ); } );
        m_list->Bind( wxEVT_LIST_ITEM_ACTIVATED, [this]( wxListEvent& ) { finish( USE ); } );
        SetSizerAndFit( outer );
        Centre();
    }

    RESULT Result() const { return m_result; }
    json   Picked() const { return m_picked; }

private:
    void finish( RESULT aResult )
    {
        long k = m_list->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );

        if( k < 0 || k >= (long) m_rows.size() )
            return;

        m_picked = m_rows[k];
        m_result = aResult;
        EndModal( wxID_OK );
    }

    json        m_rows;
    json        m_picked;
    RESULT      m_result = CANCEL;
    wxListCtrl* m_list;
    wxButton*   m_use;
    wxButton*   m_choice = nullptr;
};

} // namespace


void VENDOR_HOST::SetAssignments( std::function<bool( const std::map<std::string, json>&,
                                                     const wxString&, bool )> aAssign )
{
    assign = [aAssign]( const std::vector<std::string>& aIds, const json& aFields, const wxString& aLabel )
    {
        std::map<std::string, json> fields;

        for( const std::string& id : aIds )
            fields.emplace( id, aFields );

        return aAssign( fields, aLabel, false );
    };

    assignBatch = [aAssign]( const json& aBatch, const wxString& aLabel )
    {
        return aAssign( BatchFields( aBatch ), aLabel, true );
    };
}


void ShowVendorParts( wxWindow* aParent, VENDOR_HOST aHost, bool aLibraries )
{
    wxString server = COLLAB_SESSION::ServerUrl();

    if( ShowDesktopVendorDialog( aParent, aHost, aLibraries, server, COLLAB_AUTH::StoredToken( server ) ) )
        return;

    if( aLibraries )
        DIALOG_VENDOR_LIBRARIES( aParent, std::move( aHost ) ).ShowModal();
    else
        DIALOG_VENDOR_BOM( aParent, std::move( aHost ) ).ShowModal();
}


// ================================================================================================ the BOM

DIALOG_VENDOR_BOM::DIALOG_VENDOR_BOM( wxWindow* aParent, VENDOR_HOST aHost ) :
        DIALOG_SHIM( aParent, wxID_ANY, _( "Bill of Materials with Vendor Prices" ), wxDefaultPosition,
                     wxDefaultSize, wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_host( std::move( aHost ) )
{
    m_server = COLLAB_SESSION::ServerUrl();
    m_token = COLLAB_AUTH::StoredToken( m_server );

    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );
    wxBoxSizer* bar = new wxBoxSizer( wxHORIZONTAL );
    bar->Add( new wxStaticText( this, wxID_ANY, _( "Boards:" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    m_boards = new wxSpinCtrl( this, wxID_ANY, wxS( "1" ), wxDefaultPosition, wxSize( FromDIP( 90 ), -1 ),
                               wxSP_ARROW_KEYS, 1, 100000, 1 );
    bar->Add( m_boards, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 12 );
    m_prices = new wxButton( this, wxID_ANY, _( "Get Prices" ) );
    m_prices->SetToolTip( _( "Ask each line's vendor for its stock, price breaks and lifecycle" ) );
    m_quoteBtn = new wxButton( this, wxID_ANY, _( "Live Quote" ) );
    m_quoteBtn->SetToolTip( _( "Price every line at LCSC, Mouser, DigiKey and Farnell by its manufacturer part "
                               "number, and score its supply risk" ) );
    m_jlc = new wxButton( this, wxID_ANY, _( "JLCPCB BOM..." ) );
    m_jlc->SetToolTip( _( "Comment, Designator, Footprint, LCSC Part #: the file JLCPCB's assembly order asks for" ) );
    m_full = new wxButton( this, wxID_ANY, _( "Full BOM..." ) );
    m_full->SetToolTip( _( "Every line with stock and prices, for a spreadsheet" ) );

    for( wxButton* b : { m_prices, m_quoteBtn, m_jlc, m_full } )
        bar->Add( b, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );

    outer->Add( bar, 0, wxEXPAND | wxALL, 8 );

    m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
    outer->Add( m_summary, 0, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    wxStaticText* checksLabel = new wxStaticText( this, wxID_ANY, _( "Checks" ) );
    checksLabel->SetFont( checksLabel->GetFont().Bold() );
    outer->Add( checksLabel, 0, wxLEFT | wxRIGHT | wxTOP, 8 );
    m_checks = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 110 ) ),
                               wxLC_REPORT | wxLC_SINGLE_SEL );
    m_checks->AppendColumn( _( "Severity" ), wxLIST_FORMAT_LEFT, FromDIP( 80 ) );
    m_checks->AppendColumn( _( "Check" ), wxLIST_FORMAT_LEFT, FromDIP( 820 ) );
    outer->Add( m_checks, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 4 );

    m_list = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 980 ), FromDIP( 320 ) ),
                             wxLC_REPORT | wxLC_SINGLE_SEL );

    for( const wxString& h : { _( "References" ), _( "Qty" ), _( "Value" ), _( "Footprint" ), _( "Part" ),
                               _( "Status" ), _( "Stock" ), _( "Each" ), _( "Total" ), _( "Risk" ) } )
    {
        m_list->AppendColumn( h, h == _( "Qty" ) || h == _( "Stock" ) || h == _( "Each" ) || h == _( "Total" )
                                         ? wxLIST_FORMAT_RIGHT
                                         : wxLIST_FORMAT_LEFT );
    }

    outer->Add( m_list, 1, wxEXPAND | wxALL, 8 );

    m_supply = new wxStaticText( this, wxID_ANY, wxEmptyString );
    m_supply->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    outer->Add( m_supply, 0, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    wxBoxSizer* row = new wxBoxSizer( wxHORIZONTAL );
    m_alt = new wxButton( this, wxID_ANY, _( "Alternates..." ) );
    m_alt->SetToolTip( _( "Parts in the same package to use instead, cheapest in stock first" ) );
    m_find = new wxButton( this, wxID_ANY, _( "Find a Part..." ) );
    m_find->SetToolTip( _( "Search the vendors for this line's part and write the choice onto its parts" ) );
    row->Add( m_alt, 0, wxRIGHT, 4 );
    row->Add( m_find, 0, wxRIGHT, 4 );
    row->AddStretchSpacer();
    row->Add( new wxButton( this, wxID_OK, _( "Close" ) ), 0 );
    outer->Add( row, 0, wxEXPAND | wxALL, 8 );

    SetSizerAndFit( outer );

    m_boards->Bind( wxEVT_SPINCTRL, [this]( wxSpinEvent& ) { refresh(); } );
    m_prices->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { fetchParts(); } );
    m_quoteBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { liveQuote(); } );
    m_jlc->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { exportCsv( true ); } );
    m_full->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { exportCsv( false ); } );
    m_alt->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { alternates(); } );
    m_find->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { findPart(); } );
    m_list->Bind( wxEVT_LIST_ITEM_SELECTED, &DIALOG_VENDOR_BOM::onLine, this );
    m_list->Bind( wxEVT_LIST_ITEM_DESELECTED, &DIALOG_VENDOR_BOM::onLine, this );
    m_checks->Bind( wxEVT_LIST_ITEM_SELECTED, &DIALOG_VENDOR_BOM::onCheck, this );
    Bind( wxEVT_CLOSE_WINDOW, [this]( wxCloseEvent& e ) { if( m_host.show ) m_host.show( {} ); e.Skip(); } );
    Bind( wxEVT_BUTTON, [this]( wxCommandEvent& e ) { if( m_host.show ) m_host.show( {} ); e.Skip(); }, wxID_OK );

    collect();
    refresh();
    Centre();

    // the vendors' figures right away when signed in, as the web BOM fetches them on open
    if( !m_token.IsEmpty() )
        CallAfter( [this]() { fetchParts(); } );
}


void DIALOG_VENDOR_BOM::collect()
{
    m_lines = m_host.parts ? VENDOR_BOM::Collect( m_host.parts(), m_host.isSch ) : json::array();
}


int DIALOG_VENDOR_BOM::pickedLine() const
{
    long k = m_list->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );
    return k >= 0 && k < (long) m_lines.size() ? (int) k : -1;
}


void DIALOG_VENDOR_BOM::fetchParts()
{
    if( m_token.IsEmpty() )
    {
        wxMessageBox( _( "Sign in (File > Sign In...) to ask the vendors for prices." ), GetTitle(),
                      wxOK | wxICON_INFORMATION, this );
        return;
    }

    std::vector<std::pair<std::string, std::string>> todo;
    std::set<std::string>                            seen;

    for( const json& l : m_lines )
    {
        if( !l["vendor"].is_string() )
            continue;

        std::string v = l["vendor"].get<std::string>(), id = str( l, "vendorId" );

        if( seen.insert( v + ":" + id ).second )
            todo.push_back( { v, id } );
    }

    if( todo.empty() )
        return;

    wxProgressDialog progress( GetTitle(), _( "Asking the vendors..." ), (int) todo.size(), this,
                               wxPD_APP_MODAL | wxPD_AUTO_HIDE | wxPD_CAN_ABORT );
    std::vector<json> fetched;

    for( size_t i = 0; i < todo.size(); i++ )
    {
        if( !progress.Update( (int) i, wxString::Format( _( "%s %s" ), u8( todo[i].first ), u8( todo[i].second ) ) ) )
            break;

        COLLAB_REST::ERROR_INFO err;
        std::optional<json>     p = COLLAB_REST::GetPart( m_server, m_token, u8( todo[i].first ), u8( todo[i].second ),
                                                          wxEmptyString, &err );
        std::string             key = todo[i].first + ":" + todo[i].second;

        if( p && p->is_object() )
        {
            m_parts[key] = *p;
            fetched.push_back( *p );
        }
        else
        {
            m_parts[key] = { { "error", s8( COLLAB_REST::DescribeError( err ) ) } };
        }
    }

    // lifecycle.ts fillLifecycles: a part its vendor gives no status for (LCSC) takes DigiKey's for the same MPN
    json items = json::array();

    for( const json& p : fetched )
    {
        if( str( p, "lifecycle" ).empty() && !str( p, "mpn" ).empty() && items.size() < 300 )
            items.push_back( { { "vendor", str( p, "vendor" ) }, { "id", str( p, "vendor_id" ) } } );
    }

    if( !items.empty() )
    {
        json                body = { { "items", items } };
        std::optional<json> r = COLLAB_REST::CallJson( m_server, m_token, wxS( "POST" ), wxS( "/api/parts/status" ),
                                                       &body );

        if( r && r->contains( "parts" ) && ( *r )["parts"].is_array() )
        {
            for( const json& s : ( *r )["parts"] )
            {
                if( str( s, "lifecycle" ).empty() )
                    continue;

                for( auto& [key, p] : m_parts )
                {
                    if( str( p, "vendor" ) == str( s, "vendor" ) && str( p, "lifecycle" ).empty()
                        && wxString( u8( str( p, "vendor_id" ) ) ).Upper() == wxString( u8( str( s, "id" ) ) ).Upper() )
                    {
                        p["lifecycle"] = str( s, "lifecycle" );
                        p["lifecycle_from"] = str( s, "lifecycle_from" );
                    }
                }
            }
        }
    }

    refresh();
}


void DIALOG_VENDOR_BOM::liveQuote()
{
    if( m_token.IsEmpty() )
    {
        wxMessageBox( _( "Sign in (File > Sign In...) to ask the distributors." ), GetTitle(),
                      wxOK | wxICON_INFORMATION, this );
        return;
    }

    json items = VENDOR_BOM::QuoteItems( m_lines );

    if( items.empty() )
    {
        wxMessageBox( _( "No line names a vendor part or a manufacturer part number to price." ), GetTitle(),
                      wxOK | wxICON_INFORMATION, this );
        return;
    }

    wxBusyCursor            busy;
    json                    body = { { "items", items } };
    COLLAB_REST::ERROR_INFO err;
    std::optional<json>     r = COLLAB_REST::CallJson( m_server, m_token, wxS( "POST" ), wxS( "/api/parts/quote" ),
                                                       &body, &err );

    if( !r )
    {
        wxMessageBox( COLLAB_REST::DescribeError( err ), GetTitle(), wxOK | wxICON_ERROR, this );
        return;
    }

    m_quote = *r;
    refresh();
}


void DIALOG_VENDOR_BOM::refresh()
{
    int  boards = m_boards->GetValue();
    json parts = json::object();

    for( const auto& [k, p] : m_parts )
        parts[k] = p;

    json req = { { "boards", boards }, { "parts", parts } };

    if( m_quote && m_quote->contains( "lines" ) )
        req["quotes"] = ( *m_quote )["lines"];

    m_answer = VENDOR_BOM::BomJson( req, m_lines );
    const json& lines = m_answer["lines"];
    const json& t = m_answer["totals"];

    if( lines.empty() )
    {
        m_summary->SetLabel( wxString::Format( _( "No parts on %s. Symbols marked \"exclude from BOM\" or \"do not "
                                                  "populate\", and power symbols, are left out." ),
                                               m_host.what ) );
    }
    else
    {
        wxString s = wxString::Format( _( "%d parts in %d lines on %s, %d with a vendor part" ),
                                       t["parts"].get<int>(), t["lines"].get<int>(), m_host.what,
                                       t["matched"].get<int>() );

        if( t["matched"].get<int>() && !m_parts.empty() )
        {
            s << wxS( ", " ) << money( t["cost"].get<double>(), str( t, "currency" ) ) << wxS( " " )
              << ( boards == 1 ? _( "for one board" ) : wxString::Format( _( "for %d boards" ), boards ) );
        }

        if( !str( m_answer, "risk_text" ).empty() )
            s << wxS( "; " ) << u8( str( m_answer, "risk_text" ) );

        m_summary->SetLabel( s + wxS( "." ) );
    }

    // the checks
    m_checks->DeleteAllItems();

    for( const json& c : m_answer["checks"] )
    {
        std::string sev = str( c, "severity" );
        long        k = m_checks->InsertItem( m_checks->GetItemCount(),
                                              sev == "error" ? _( "Error" ) : sev == "warning" ? _( "Warning" ) : _( "Note" ) );
        m_checks->SetItem( k, 1, u8( str( c, "text" ) ) );
        m_checks->SetItemTextColour( k, sev == "error" ? wxColour( 200, 40, 40 ) : sev == "warning"
                                                                                     ? wxColour( 183, 121, 31 )
                                                                                     : wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT ) );
    }

    if( !m_checks->GetItemCount() && !lines.empty() )
        m_checks->SetItem( m_checks->InsertItem( 0, wxEmptyString ), 1, _( "Nothing to fix." ) );

    // the lines
    std::map<std::string, json> risk;

    if( m_answer.contains( "supply" ) )
    {
        for( const json& q : m_answer["supply"]["lines"] )
            risk[str( q, "key" )] = q;
    }

    long keep = m_list->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );
    m_list->DeleteAllItems();

    for( size_t i = 0; i < lines.size(); i++ )
    {
        const json& l = lines[i];
        double      need = (double) l["refs"].size() * boards;
        const json& p = l["part"];
        json        pr = p.is_object() ? VENDOR_BOM::PriceAt( p.value( "prices", json::array() ), need ) : json();
        std::string fp = str( l, "footprint" );
        size_t      colon = fp.find( ':' );
        long        k = m_list->InsertItem( (long) i, refList( strings( l["refs"] ) ) );

        m_list->SetItem( k, 1, u8( VENDOR_BOM::JsNum( need ) ) );
        m_list->SetItem( k, 2, u8( str( l, "value" ) ) );
        m_list->SetItem( k, 3, u8( colon != std::string::npos ? fp.substr( colon + 1 ) : fp ) );

        wxString part;

        if( l["vendor"].is_string() )
        {
            std::string mpn = p.is_object() && !str( p, "mpn" ).empty() ? str( p, "mpn" )
                              : !str( l, "mpn" ).empty()                 ? str( l, "mpn" )
                                                                         : str( l, "vendorId" );
            std::string vn = p.is_object() ? str( p, "vendor_name" ) : wxString( u8( str( l, "vendor" ) ) ).Upper().ToStdString();
            part << u8( mpn ) << wxS( "  (" ) << u8( vn ) << wxS( " " ) << u8( str( l, "vendorId" ) ) << wxS( ")" );

            if( !str( l, "err" ).empty() )
                part << wxS( "  " ) << _( "not found" );

            size_t nChoices = VENDOR_BOM::ParseChoices( str( l, "choices" ) ).size();

            if( nChoices )
                part << wxString::Format( wxS( "  +%d " ), (int) nChoices ) << ( nChoices == 1 ? _( "choice" ) : _( "choices" ) );
        }
        else if( l["ids"].empty() && !l["elsewhere"].empty() )
        {
            part << _( "on " ) << u8( strings( l["elsewhere"] ).empty() ? "" : strings( l["elsewhere"] )[0] );
        }
        else
        {
            part << ( str( l, "mpn" ).empty() ? _( "no vendor part" ) : u8( str( l, "mpn" ) ) );
        }

        m_list->SetItem( k, 4, part );
        const json& h = m_answer["health"][i];
        m_list->SetItem( k, 5, u8( str( h, "label" ) ) );

        if( p.is_object() && p["stock"].is_number() )
            m_list->SetItem( k, 6, stockText( p["stock"].get<double>() ) );

        if( !pr.is_null() )
        {
            m_list->SetItem( k, 7, money( pr["price"].get<double>(), str( pr, "currency" ) ) );
            m_list->SetItem( k, 8, money( pr["price"].get<double>() * need, str( pr, "currency" ) ) );
        }

        auto r = risk.find( str( l, "key" ) );

        if( r != risk.end() && r->second["risk"].is_object() )
        {
            const json& rk = r->second["risk"];
            m_list->SetItem( k, 9, wxString::Format( wxS( "%s (%d)" ), u8( str( rk, "level" ) ),
                                                     (int) rk["score"].get<double>() ) );
        }

        std::string sev = str( h, "severity" );

        if( sev == "bad" )
            m_list->SetItemTextColour( k, wxColour( 200, 40, 40 ) );
        else if( sev == "warn" )
            m_list->SetItemTextColour( k, wxColour( 183, 121, 31 ) );
    }

    autosize( m_list );

    if( keep >= 0 && keep < m_list->GetItemCount() )
        m_list->SetItemState( keep, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );

    // the live quote: the best mix and each distributor alone
    if( m_answer.contains( "supply" ) )
    {
        const json& s = m_answer["supply"];
        wxString    t2 = wxString::Format( _( "Live quote: best mix %s for %d of %d lines" ),
                                           money( s["best_total_usd"].get<double>(), "USD" ), s["priced"].get<int>(),
                                           (int) lines.size() );

        for( const json& v : s["by_vendor"] )
        {
            t2 << wxS( "; " ) << u8( str( v, "vendor_name" ) ) << wxS( " " )
               << money( v["total"].get<double>(), str( v, "currency" ) )
               << wxString::Format( _( " (%d lines%s)" ), v["lines"].get<int>(),
                                    v["complete"].get<bool>() ? _( ", all" ) : wxString() );
        }

        const json& rk = s["risk"];
        t2 << wxString::Format( _( ". Supply risk: %d critical, %d high, %d medium, %d low." ), rk["critical"].get<int>(),
                                rk["high"].get<int>(), rk["medium"].get<int>(), rk["low"].get<int>() );

        if( m_quote && m_quote->contains( "not_configured" ) && !( *m_quote )["not_configured"].empty() )
            t2 << wxS( " " ) << _( "Not asked (no API key): " ) << u8( ( *m_quote )["not_configured"].dump() );

        m_supply->SetLabel( t2 );
        m_supply->Wrap( FromDIP( 960 ) );
    }
    else
    {
        m_supply->SetLabel( wxEmptyString );
    }

    m_jlc->Enable( !lines.empty() );
    m_full->Enable( !lines.empty() );
    m_quoteBtn->Enable( !lines.empty() );
    wxCommandEvent none;
    wxListEvent    e;
    onLine( e );
    Layout();
}


void DIALOG_VENDOR_BOM::onLine( wxListEvent& aEvent )
{
    int k = pickedLine();
    m_alt->Enable( k >= 0 && !m_lines[k]["ids"].empty() && m_lines[k]["vendor"].is_string() );
    m_find->Enable( k >= 0 && !m_lines[k]["ids"].empty() );

    if( k >= 0 && m_host.show && aEvent.GetEventType() == wxEVT_LIST_ITEM_SELECTED )
        m_host.show( strings( m_lines[k]["ids"] ) );
}


void DIALOG_VENDOR_BOM::onCheck( wxListEvent& aEvent )
{
    long k = aEvent.GetIndex();
    const json& checks = m_answer["checks"];

    if( k < 0 || k >= (long) checks.size() || !m_host.show )
        return;

    std::vector<std::string> keys = strings( checks[k]["keys"] ), ids;

    for( size_t i = 0; i < m_lines.size(); i++ )
    {
        if( std::find( keys.begin(), keys.end(), str( m_lines[i], "key" ) ) == keys.end() )
            continue;

        for( const std::string& id : strings( m_lines[i]["ids"] ) )
            ids.push_back( id );

        if( keys.size() == 1 )
        {
            m_list->SetItemState( (long) i, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );
            m_list->EnsureVisible( (long) i );
        }
    }

    m_host.show( ids );
}


void DIALOG_VENDOR_BOM::exportCsv( bool aJlc )
{
    wxString    stem = u8( sanitize( m_host.projectName ) );
    wxString    name = stem + ( aJlc ? wxS( "-jlcpcb-bom.csv" ) : wxS( "-bom.csv" ) );
    wxFileDialog dlg( this, aJlc ? _( "Save JLCPCB BOM" ) : _( "Save Full BOM" ), wxEmptyString, name,
                      _( "CSV files (*.csv)|*.csv" ), wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    std::string text = str( m_answer, aJlc ? "jlc_csv" : "full_csv" );
    wxFFile     f( dlg.GetPath(), wxS( "wb" ) );

    if( !f.IsOpened() || !f.Write( text.data(), text.size() ) )
        wxMessageBox( wxString::Format( _( "Could not write %s." ), dlg.GetPath() ), GetTitle(), wxOK | wxICON_ERROR, this );
}


void DIALOG_VENDOR_BOM::alternates()
{
    int k = pickedLine();

    if( k < 0 )
        return;

    // the line as the answer has it (with its part), so the ranking sees the vendor's figures
    json                    line = m_answer["lines"][k];
    std::string             q = VENDOR_BOM::AlternateQuery( line );
    COLLAB_REST::ERROR_INFO err;
    std::optional<json>     r;

    {
        wxBusyCursor busy;
        r = COLLAB_REST::SearchParts( m_server, m_token, u8( q ), 25, &err );
    }

    if( !r )
    {
        wxMessageBox( COLLAB_REST::DescribeError( err ), _( "Alternates" ), wxOK | wxICON_ERROR, this );
        return;
    }

    int  boards = m_boards->GetValue();
    json ranked = VENDOR_BOM::RankAlternates( line, r->value( "results", json::array() ), boards );

    if( ranked.size() > 12 )
        ranked.erase( ranked.begin() + 12, ranked.end() );

    if( ranked.empty() )
    {
        wxMessageBox( wxString::Format( _( "No alternate in the same package for \"%s\"." ), u8( q ) ), _( "Alternates" ),
                      wxOK | wxICON_INFORMATION, this );
        return;
    }

    std::vector<std::string> refs = strings( line["refs"] );
    json                     choices = VENDOR_BOM::ParseChoices( str( line, "choices" ) );
    wxString                 intro = wxString::Format( _( "Alternates for %s (%s), searched as \"%s\"." ), refList( refs ),
                                                       u8( str( line, "value" ) ), u8( q ) );

    if( !choices.empty() )
    {
        intro << wxS( " " ) << _( "Approved:" );

        for( const json& c : choices )
            intro << wxS( " " ) << u8( VENDOR_BOM::ChoiceText( c ) );
    }

    DIALOG_PICK_PART dlg( this, _( "Alternates" ), intro, ranked, (double) refs.size() * boards, true );

    if( dlg.ShowModal() != wxID_OK || dlg.Result() == DIALOG_PICK_PART::CANCEL )
        return;

    json p = dlg.Picked();
    json next = { { "vendor", str( p, "vendor" ) }, { "id", str( p, "vendor_id" ) }, { "mpn", str( p, "mpn" ) } };
    json fields;

    if( dlg.Result() == DIALOG_PICK_PART::CHOICE )
    {
        std::string have = str( line, "choices" );
        fields = { { VENDOR_BOM::CHOICES_FIELD, ( have.empty() ? "" : have + "; " ) + VENDOR_BOM::ChoiceText( next ) } };
    }
    else
    {
        wxBusyCursor        busy;
        std::optional<json> full = COLLAB_REST::GetPart( m_server, m_token, u8( str( p, "vendor" ) ),
                                                         u8( str( p, "vendor_id" ) ), wxEmptyString, &err );

        if( !full )
        {
            wxMessageBox( COLLAB_REST::DescribeError( err ), _( "Alternates" ), wxOK | wxICON_ERROR, this );
            return;
        }

        fields = VENDOR_BOM::SwitchFields( line, full->value( "fields", json::object() ), next );
    }

    fields.erase( "Datasheet" );

    if( !m_host.assign || !m_host.assign( strings( line["ids"] ), fields,
                                          dlg.Result() == DIALOG_PICK_PART::CHOICE ? _( "Add Part Choice" )
                                                                                   : _( "Use Alternate Part" ) ) )
    {
        wxMessageBox( _( "Those parts are no longer in the document." ), _( "Alternates" ), wxOK | wxICON_INFORMATION, this );
        return;
    }

    collect();
    refresh();
}


void DIALOG_VENDOR_BOM::findPart()
{
    int k = pickedLine();

    if( k < 0 )
        return;

    const json& line = m_lines[k];
    std::string size = VENDOR_BOM::FootprintSize( str( line, "footprint" ) );
    std::string q = !str( line, "mpn" ).empty() ? str( line, "mpn" ) : str( line, "value" ) + ( size.empty() ? "" : " " + size );
    wxTextEntryDialog ask( this, _( "Search the vendors for:" ), _( "Find a Part" ), u8( q ) );

    if( ask.ShowModal() != wxID_OK || ask.GetValue().Trim().IsEmpty() )
        return;

    COLLAB_REST::ERROR_INFO err;
    std::optional<json>     r;

    {
        wxBusyCursor busy;
        r = COLLAB_REST::SearchParts( m_server, m_token, ask.GetValue().Trim(), 25, &err );
    }

    if( !r )
    {
        wxMessageBox( COLLAB_REST::DescribeError( err ), _( "Find a Part" ), wxOK | wxICON_ERROR, this );
        return;
    }

    json hits = r->value( "results", json::array() );

    if( hits.empty() )
    {
        wxMessageBox( _( "No vendor lists a part for that search." ), _( "Find a Part" ), wxOK | wxICON_INFORMATION, this );
        return;
    }

    std::vector<std::string> refs = strings( line["refs"] );
    DIALOG_PICK_PART dlg( this, _( "Find a Part" ),
                          wxString::Format( _( "Pick the part to write onto %s." ), refList( refs ) ), hits,
                          (double) refs.size() * m_boards->GetValue(), false );

    if( dlg.ShowModal() != wxID_OK || dlg.Result() != DIALOG_PICK_PART::USE )
        return;

    json                p = dlg.Picked();
    std::optional<json> full;

    {
        wxBusyCursor busy;
        full = COLLAB_REST::GetPart( m_server, m_token, u8( str( p, "vendor" ) ), u8( str( p, "vendor_id" ) ),
                                     wxEmptyString, &err );
    }

    if( !full )
    {
        wxMessageBox( COLLAB_REST::DescribeError( err ), _( "Find a Part" ), wxOK | wxICON_ERROR, this );
        return;
    }

    json fields = full->value( "fields", json::object() );
    fields.erase( "Datasheet" );

    if( !m_host.assign || !m_host.assign( strings( line["ids"] ), fields, _( "Assign Part" ) ) )
    {
        wxMessageBox( _( "Those parts are no longer in the document." ), _( "Find a Part" ), wxOK | wxICON_INFORMATION, this );
        return;
    }

    collect();
    fetchParts();
}


// ================================================================================================ the libraries

DIALOG_VENDOR_LIBRARIES::DIALOG_VENDOR_LIBRARIES( wxWindow* aParent, VENDOR_HOST aHost ) :
        DIALOG_SHIM( aParent, wxID_ANY, _( "Part Libraries" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_host( std::move( aHost ) )
{
    m_server = COLLAB_SESSION::ServerUrl();
    m_token = COLLAB_AUTH::StoredToken( m_server );

    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* intro = new wxStaticText( this, wxID_ANY,
            _( "A library is a list of part references. It stores only where each part comes from and its part "
               "numbers; the symbol, footprint and prices are fetched when you use the part, and kept so the library "
               "still works when a vendor is unreachable." ) );
    intro->Wrap( FromDIP( 900 ) );
    intro->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    outer->Add( intro, 0, wxALL, 8 );

    wxBoxSizer* cols = new wxBoxSizer( wxHORIZONTAL );
    wxBoxSizer* left = new wxBoxSizer( wxVERTICAL );
    m_libList = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 280 ), FromDIP( 360 ) ),
                                wxLC_REPORT | wxLC_SINGLE_SEL );
    m_libList->AppendColumn( _( "Library" ), wxLIST_FORMAT_LEFT, FromDIP( 150 ) );
    m_libList->AppendColumn( _( "Parts" ), wxLIST_FORMAT_RIGHT, FromDIP( 50 ) );
    m_libList->AppendColumn( _( "Owner" ), wxLIST_FORMAT_LEFT, FromDIP( 80 ) );
    left->Add( m_libList, 1, wxEXPAND );

    wxGridSizer* lb = new wxGridSizer( 2, 4, 4 );
    m_new = new wxButton( this, wxID_ANY, _( "New..." ) );
    m_rename = new wxButton( this, wxID_ANY, _( "Rename..." ) );
    m_delete = new wxButton( this, wxID_ANY, _( "Delete" ) );
    m_share = new wxButton( this, wxID_ANY, _( "Share with Project" ) );
    m_share->SetToolTip( _( "Everyone in this project can use the library; its editors can add to it" ) );
    m_refresh = new wxButton( this, wxID_ANY, _( "Refresh All" ) );
    m_refresh->SetToolTip( _( "Fetch every part in this library from its vendor again" ) );
    m_export = new wxButton( this, wxID_ANY, _( "Export for KiCad..." ) );
    m_export->SetToolTip( _( "A .kicad_sym symbol library, a .pretty footprint folder and the 3D models, as a zip" ) );

    for( wxButton* b : { m_new, m_rename, m_delete, m_share, m_refresh, m_export } )
        lb->Add( b, 0, wxEXPAND );

    left->Add( lb, 0, wxEXPAND | wxTOP, 6 );
    cols->Add( left, 0, wxEXPAND | wxRIGHT, 8 );

    wxBoxSizer* right = new wxBoxSizer( wxVERTICAL );
    m_items = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 640 ), FromDIP( 360 ) ),
                              wxLC_REPORT | wxLC_SINGLE_SEL );

    for( const wxString& h : { _( "Part" ), _( "Manufacturer" ), _( "Vendor" ), _( "Package" ), _( "Stock" ),
                               _( "Each" ), _( "Note" ) } )
    {
        m_items->AppendColumn( h );
    }

    right->Add( m_items, 1, wxEXPAND );
    m_note = new wxStaticText( this, wxID_ANY, wxEmptyString );
    m_note->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    right->Add( m_note, 0, wxEXPAND | wxTOP, 4 );

    wxBoxSizer* ib = new wxBoxSizer( wxHORIZONTAL );
    m_place = new wxButton( this, wxID_ANY, _( "Place" ) );
    m_add = new wxButton( this, wxID_ANY, _( "Add Part..." ) );
    m_add->SetToolTip( _( "Search the vendors and save a part to this library" ) );
    m_noteBtn = new wxButton( this, wxID_ANY, _( "Edit Note..." ) );
    m_remove = new wxButton( this, wxID_ANY, _( "Remove" ) );

    for( wxButton* b : { m_place, m_add, m_noteBtn, m_remove } )
        ib->Add( b, 0, wxRIGHT, 4 );

    right->Add( ib, 0, wxTOP, 6 );
    cols->Add( right, 1, wxEXPAND );
    outer->Add( cols, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    wxStdDialogButtonSizer* sdb = new wxStdDialogButtonSizer();
    sdb->AddButton( new wxButton( this, wxID_OK, _( "Close" ) ) );
    sdb->Realize();
    outer->Add( sdb, 0, wxEXPAND | wxALL, 8 );
    SetSizerAndFit( outer );

    m_libList->Bind( wxEVT_LIST_ITEM_SELECTED, &DIALOG_VENDOR_LIBRARIES::onLibrary, this );
    m_items->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& ) { buttons(); } );
    m_items->Bind( wxEVT_LIST_ITEM_DESELECTED, [this]( wxListEvent& ) { buttons(); } );
    m_items->Bind( wxEVT_LIST_ITEM_ACTIVATED, [this]( wxListEvent& ) { placeItem(); } );
    m_new->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { newLibrary(); } );
    m_rename->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { renameLibrary(); } );
    m_delete->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { deleteLibrary(); } );
    m_share->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { shareLibrary(); } );
    m_refresh->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { refreshLibrary(); } );
    m_export->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { exportLibrary(); } );
    m_add->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { addPart(); } );
    m_remove->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { removeItem(); } );
    m_noteBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { editNote(); } );
    m_place->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { placeItem(); } );

    if( m_token.IsEmpty() )
        m_note->SetLabel( _( "Sign in (File > Sign In...) to use your part libraries." ) );
    else
        loadLibraries();

    buttons();
    Centre();
}


std::optional<json> DIALOG_VENDOR_LIBRARIES::call( const wxString& aMethod, const wxString& aPath, const json* aBody )
{
    wxBusyCursor            busy;
    COLLAB_REST::ERROR_INFO err;
    std::optional<json>     r = COLLAB_REST::CallJson( m_server, m_token, aMethod, aPath, aBody, &err );

    if( !r )
        wxMessageBox( COLLAB_REST::DescribeError( err ), GetTitle(), wxOK | wxICON_ERROR, this );

    return r;
}


void DIALOG_VENDOR_LIBRARIES::loadLibraries( const std::string& aSelect )
{
    wxString path = wxS( "/api/libraries" );

    if( !m_host.projectId.IsEmpty() )
        path << wxS( "?project=" ) << m_host.projectId;

    std::optional<json> r = call( wxS( "GET" ), path );
    m_libs = r && r->contains( "libraries" ) && ( *r )["libraries"].is_array() ? ( *r )["libraries"] : json::array();
    m_libList->DeleteAllItems();
    long pick = -1;

    for( size_t i = 0; i < m_libs.size(); i++ )
    {
        const json& l = m_libs[i];
        long        k = m_libList->InsertItem( (long) i, u8( str( l, "name" ) ) );
        m_libList->SetItem( k, 1, wxString::Format( wxS( "%d" ), l.value( "items", 0 ) ) );
        m_libList->SetItem( k, 2, l.value( "mine", false ) ? _( "you" ) : u8( str( l, "owner_login" ) ) );

        if( str( l, "id" ) == aSelect )
            pick = k;
    }

    if( pick < 0 && !m_libs.empty() )
        pick = 0;

    if( m_libs.empty() )
    {
        m_lib = json();
        m_items->DeleteAllItems();
        m_note->SetLabel( _( "No libraries yet. New... makes one; a part found under Add Part... is saved to it." ) );
    }
    else
    {
        m_libList->SetItemState( pick, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );   // opens it
    }

    buttons();
}


void DIALOG_VENDOR_LIBRARIES::onLibrary( wxListEvent& aEvent )
{
    long k = aEvent.GetIndex();

    if( k >= 0 && k < (long) m_libs.size() )
        openLibrary( str( m_libs[k], "id" ) );
}


void DIALOG_VENDOR_LIBRARIES::openLibrary( const std::string& aId )
{
    std::optional<json> r = call( wxS( "GET" ), wxS( "/api/libraries/" ) + u8( aId ) );
    m_lib = r ? *r : json();
    m_note->SetLabel( wxEmptyString );
    showItems();
}


void DIALOG_VENDOR_LIBRARIES::showItems()
{
    m_items->DeleteAllItems();

    if( m_lib.is_object() )
    {
        for( const json& it : m_lib.value( "items", json::array() ) )
        {
            std::string mpn = str( it, "mpn" ).empty() ? str( it, "vendor_id" ) : str( it, "mpn" );
            long        k = m_items->InsertItem( m_items->GetItemCount(), u8( mpn ) );
            json        pr = VENDOR_BOM::PriceAt( it.value( "prices", json::array() ), 1 );
            m_items->SetItem( k, 1, u8( str( it, "manufacturer" ) ) );
            m_items->SetItem( k, 2, u8( str( it, "vendor_name" ) + " " + str( it, "vendor_id" ) ) );
            m_items->SetItem( k, 3, u8( str( it, "package" ) ) );
            m_items->SetItem( k, 4, it["stock"].is_number() ? stockText( it["stock"].get<double>() ) : wxString() );
            m_items->SetItem( k, 5, pr.is_null() ? wxString() : money( pr["price"].get<double>(), str( pr, "currency" ) ) );
            m_items->SetItem( k, 6, u8( str( it, "note" ) ) );
        }

        if( m_lib.value( "items", json::array() ).empty() && m_note->GetLabel().IsEmpty() )
            m_note->SetLabel( _( "This library is empty. Add Part... finds one at the vendors." ) );
    }

    autosize( m_items );
    buttons();
}


int DIALOG_VENDOR_LIBRARIES::pickedItem() const
{
    long k = m_items->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );
    return m_lib.is_object() && k >= 0 && k < (long) m_lib.value( "items", json::array() ).size() ? (int) k : -1;
}


void DIALOG_VENDOR_LIBRARIES::buttons()
{
    bool signedIn = !m_token.IsEmpty();
    bool open = m_lib.is_object();
    bool edit = open && m_lib.value( "can_edit", false );
    bool item = pickedItem() >= 0;

    m_new->Enable( signedIn );
    m_rename->Enable( edit );
    m_delete->Enable( open && m_lib.value( "mine", false ) );
    m_share->Enable( open && m_lib.value( "mine", false ) && !m_host.projectId.IsEmpty()
                     && str( m_lib, "project_id" ) != s8( m_host.projectId ) );
    m_refresh->Enable( open && !m_lib.value( "items", json::array() ).empty() );
    m_export->Enable( open );
    m_add->Enable( edit );
    m_remove->Enable( edit && item );
    m_noteBtn->Enable( edit && item );
    m_place->Enable( item && (bool) m_host.place );
}


void DIALOG_VENDOR_LIBRARIES::newLibrary()
{
    wxTextEntryDialog dlg( this, _( "Library name:" ), _( "New Library" ) );

    if( dlg.ShowModal() != wxID_OK || dlg.GetValue().Trim().IsEmpty() )
        return;

    json body = { { "name", s8( dlg.GetValue().Trim() ) } };

    if( std::optional<json> r = call( wxS( "POST" ), wxS( "/api/libraries" ), &body ) )
        loadLibraries( str( *r, "id" ) );
}


void DIALOG_VENDOR_LIBRARIES::renameLibrary()
{
    if( !m_lib.is_object() )
        return;

    wxTextEntryDialog dlg( this, _( "Library name:" ), _( "Rename Library" ), u8( str( m_lib, "name" ) ) );

    if( dlg.ShowModal() != wxID_OK || dlg.GetValue().Trim().IsEmpty() || s8( dlg.GetValue().Trim() ) == str( m_lib, "name" ) )
        return;

    json body = { { "name", s8( dlg.GetValue().Trim() ) } };

    if( call( wxS( "PATCH" ), wxS( "/api/libraries/" ) + u8( str( m_lib, "id" ) ), &body ) )
        loadLibraries( str( m_lib, "id" ) );
}


void DIALOG_VENDOR_LIBRARIES::deleteLibrary()
{
    if( !m_lib.is_object() )
        return;

    if( wxMessageBox( wxString::Format( _( "Delete the library \"%s\"? The parts stay at their vendors; only this list "
                                           "of them is removed." ),
                                        u8( str( m_lib, "name" ) ) ),
                      _( "Delete Library" ), wxYES_NO | wxICON_QUESTION, this )
        != wxYES )
    {
        return;
    }

    if( call( wxS( "DELETE" ), wxS( "/api/libraries/" ) + u8( str( m_lib, "id" ) ) ) )
    {
        m_lib = json();
        loadLibraries();
    }
}


void DIALOG_VENDOR_LIBRARIES::shareLibrary()
{
    if( !m_lib.is_object() || m_host.projectId.IsEmpty() )
        return;

    json body = { { "project_id", s8( m_host.projectId ) } };

    if( call( wxS( "PATCH" ), wxS( "/api/libraries/" ) + u8( str( m_lib, "id" ) ), &body ) )
        loadLibraries( str( m_lib, "id" ) );
}


void DIALOG_VENDOR_LIBRARIES::refreshLibrary()
{
    if( !m_lib.is_object() )
        return;

    std::optional<json> r = call( wxS( "POST" ), wxS( "/api/libraries/" ) + u8( str( m_lib, "id" ) ) + wxS( "/refresh" ) );

    if( !r )
        return;

    if( r->contains( "library" ) )
        m_lib = ( *r )["library"];

    int refreshed = r->value( "refreshed", 0 );
    int failed = r->contains( "failed" ) && ( *r )["failed"].is_array() ? (int) ( *r )["failed"].size() : 0;
    m_note->SetLabel( failed ? wxString::Format( _( "%d refreshed, %d could not be reached and kept their saved copy." ),
                                                 refreshed, failed )
                             : wxString::Format( _( "%d parts refreshed." ), refreshed ) );
    showItems();
}


void DIALOG_VENDOR_LIBRARIES::exportLibrary()
{
    if( !m_lib.is_object() )
        return;

    wxFileDialog dlg( this, _( "Export Library for KiCad" ), wxEmptyString,
                      u8( sanitize( u8( str( m_lib, "name" ) ) ) ) + wxS( ".zip" ), _( "Zip files (*.zip)|*.zip" ),
                      wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    COLLAB_REST::ERROR_INFO    err;
    std::optional<std::string> bytes;

    {
        wxBusyCursor busy;
        bytes = COLLAB_REST::DownloadBytes( m_server, m_token,
                                            wxS( "/api/libraries/" ) + u8( str( m_lib, "id" ) ) + wxS( "/export.zip" ), &err );
    }

    if( !bytes )
    {
        wxMessageBox( COLLAB_REST::DescribeError( err ), GetTitle(), wxOK | wxICON_ERROR, this );
        return;
    }

    wxFFile f( dlg.GetPath(), wxS( "wb" ) );

    if( !f.IsOpened() || !f.Write( bytes->data(), bytes->size() ) )
        wxMessageBox( wxString::Format( _( "Could not write %s." ), dlg.GetPath() ), GetTitle(), wxOK | wxICON_ERROR, this );
    else
        m_note->SetLabel( wxString::Format( _( "Saved %s." ), dlg.GetPath() ) );
}


void DIALOG_VENDOR_LIBRARIES::addPart()
{
    if( !m_lib.is_object() )
        return;

    wxTextEntryDialog ask( this, _( "Search the vendors for (words or a part number):" ), _( "Add Part" ) );

    if( ask.ShowModal() != wxID_OK || ask.GetValue().Trim().IsEmpty() )
        return;

    COLLAB_REST::ERROR_INFO err;
    std::optional<json>     r;

    {
        wxBusyCursor busy;
        r = COLLAB_REST::SearchParts( m_server, m_token, ask.GetValue().Trim(), 25, &err );
    }

    if( !r )
    {
        wxMessageBox( COLLAB_REST::DescribeError( err ), GetTitle(), wxOK | wxICON_ERROR, this );
        return;
    }

    json hits = r->value( "results", json::array() );

    if( hits.empty() )
    {
        wxMessageBox( _( "No vendor lists a part for that search." ), GetTitle(), wxOK | wxICON_INFORMATION, this );
        return;
    }

    DIALOG_PICK_PART dlg( this, _( "Add Part" ),
                          wxString::Format( _( "Pick the part to save to %s." ), u8( str( m_lib, "name" ) ) ), hits, 1,
                          false );

    if( dlg.ShowModal() != wxID_OK || dlg.Result() != DIALOG_PICK_PART::USE )
        return;

    json p = dlg.Picked();
    json body = { { "vendor", str( p, "vendor" ) }, { "vendor_id", str( p, "vendor_id" ) } };

    if( std::optional<json> lib = call( wxS( "POST" ), wxS( "/api/libraries/" ) + u8( str( m_lib, "id" ) ) + wxS( "/items" ), &body ) )
    {
        m_lib = *lib;
        loadLibraries( str( m_lib, "id" ) );
    }
}


void DIALOG_VENDOR_LIBRARIES::removeItem()
{
    int k = pickedItem();

    if( k < 0 )
        return;

    const json& it = m_lib["items"][k];

    if( std::optional<json> lib = call( wxS( "DELETE" ), wxS( "/api/libraries/" ) + u8( str( m_lib, "id" ) )
                                                                 + wxS( "/items/" ) + u8( str( it, "id" ) ) ) )
    {
        m_lib = *lib;
        loadLibraries( str( m_lib, "id" ) );
    }
}


void DIALOG_VENDOR_LIBRARIES::editNote()
{
    int k = pickedItem();

    if( k < 0 )
        return;

    json              it = m_lib["items"][k];
    wxTextEntryDialog dlg( this, _( "Note:" ), _( "Edit Note" ), u8( str( it, "note" ) ) );

    if( dlg.ShowModal() != wxID_OK )
        return;

    json body = { { "note", s8( dlg.GetValue() ) } };

    if( std::optional<json> lib = call( wxS( "PATCH" ), wxS( "/api/libraries/" ) + u8( str( m_lib, "id" ) )
                                                                + wxS( "/items/" ) + u8( str( it, "id" ) ), &body ) )
    {
        m_lib = *lib;
        showItems();
    }
}


void DIALOG_VENDOR_LIBRARIES::placeItem()
{
    int k = pickedItem();

    if( k < 0 || !m_host.place )
        return;

    const json&             it = m_lib["items"][k];
    wxString                nick = u8( str( m_lib, "nickname" ) );
    COLLAB_REST::ERROR_INFO err;
    std::optional<json>     part;

    {
        wxBusyCursor busy;
        part = COLLAB_REST::GetPart( m_server, m_token, u8( str( it, "vendor" ) ), u8( str( it, "vendor_id" ) ), nick, &err );
    }

    if( !part )
    {
        wxMessageBox( COLLAB_REST::DescribeError( err ), GetTitle(), wxOK | wxICON_ERROR, this );
        return;
    }

    wxString why;

    if( !m_host.place( *part, nick, why ) )
    {
        wxMessageBox( why, GetTitle(), wxOK | wxICON_INFORMATION, this );
        return;
    }

    // the part is on the cursor: get out of the way
    EndModal( wxID_OK );
}
