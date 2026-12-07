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

#include "dialog_requirements.h"

#include <algorithm>
#include <map>
#include <set>

#include <board.h>
#include <collab/collab_auth.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
#include <footprint.h>
#include <pcb_edit_frame.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <wx/busyinfo.h>
#include <wx/button.h>
#include <wx/choice.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/statbox.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>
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
    auto it = j.find( k );
    return it != j.end() && it->is_string() ? it->get<std::string>() : std::string();
}

std::string trim( const std::string& s )
{
    size_t a = s.find_first_not_of( " \t\r\n" ), b = s.find_last_not_of( " \t\r\n" );
    return a == std::string::npos ? std::string() : s.substr( a, b - a + 1 );
}

std::string lower( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return (char) std::tolower( c ); } );
    return s;
}

/// One CSV line's cells: quoted cells may hold commas and "" for a quote.
std::vector<std::string> csvCells( const std::string& line )
{
    std::vector<std::string> out;
    std::string              cur;
    bool                     q = false;

    for( size_t i = 0; i < line.size(); ++i )
    {
        char c = line[i];

        if( q )
        {
            if( c == '"' && i + 1 < line.size() && line[i + 1] == '"' )
            {
                cur += '"';
                ++i;
            }
            else if( c == '"' )
                q = false;
            else
                cur += c;
        }
        else if( c == '"' )
            q = true;
        else if( c == ',' )
        {
            out.push_back( cur );
            cur.clear();
        }
        else
            cur += c;
    }

    out.push_back( cur );

    for( std::string& s : out )
        s = trim( s );

    return out;
}

const std::vector<std::pair<std::string, wxString>>& statuses()
{
    static const std::vector<std::pair<std::string, wxString>> s = {
        { "open", _( "Open" ) }, { "met", _( "Met" ) }, { "failed", _( "Failed" ) }, { "waived", _( "Waived" ) }
    };
    return s;
}

const std::vector<std::pair<std::string, wxString>>& linkKinds()
{
    static const std::vector<std::pair<std::string, wxString>> s = { { "ref", _( "Part" ) },
                                                                     { "net", _( "Net" ) },
                                                                     { "rule", _( "Rule" ) },
                                                                     { "document", _( "Document" ) },
                                                                     { "measure", _( "Measurement" ) } };
    return s;
}

wxString linkText( const json& l, bool aKindLabel )
{
    std::string kind = str( l, "kind" );
    wxString    k = u8( kind );

    if( aKindLabel )
    {
        for( const auto& [id, label] : linkKinds() )
            if( id == kind )
                k = label;
    }

    wxString t = k + wxS( ": " ) + u8( str( l, "target" ) );

    if( !str( l, "note" ).empty() )
        t << wxS( " (" ) << u8( str( l, "note" ) ) << wxS( ")" );

    return t;
}

} // namespace


namespace ANALYSIS
{

std::vector<REQ_ROW> ParseRequirementsCsv( const std::string& aText, std::string& aError )
{
    std::string text = aText;

    if( text.rfind( "\xEF\xBB\xBF", 0 ) == 0 )
        text = text.substr( 3 );

    std::vector<std::string> lines;
    size_t                   pos = 0;

    while( pos <= text.size() )
    {
        size_t      nl = text.find( '\n', pos );
        std::string l = text.substr( pos, nl == std::string::npos ? std::string::npos : nl - pos );

        if( !l.empty() && l.back() == '\r' )
            l.pop_back();

        if( !trim( l ).empty() )
            lines.push_back( l );

        if( nl == std::string::npos )
            break;

        pos = nl + 1;
    }

    if( lines.size() < 2 )
    {
        aError = "The CSV needs a header row (key,title,text,status) and one row per requirement.";
        return {};
    }

    std::vector<std::string> head = csvCells( lower( lines[0] ) );
    auto col = [&]( const std::string& n ) -> int
    {
        auto it = std::find( head.begin(), head.end(), n );
        return it == head.end() ? -1 : (int) ( it - head.begin() );
    };

    if( col( "title" ) < 0 )
    {
        aError = "The CSV needs a title column.";
        return {};
    }

    std::vector<REQ_ROW> rows;

    for( size_t i = 1; i < lines.size(); ++i )
    {
        std::vector<std::string> c = csvCells( lines[i] );
        auto get = [&]( const std::string& n ) -> std::string
        {
            int k = col( n );
            return k >= 0 && k < (int) c.size() ? c[k] : std::string();
        };

        REQ_ROW r;
        r.title = get( "title" );

        if( r.title.empty() )
            continue;

        std::string status = lower( get( "status" ) );

        if( !get( "key" ).empty() )
            r.key = get( "key" );

        if( !get( "text" ).empty() )
            r.text = get( "text" );

        if( status == "open" || status == "met" || status == "failed" || status == "waived" )
            r.status = status;

        if( !get( "verification" ).empty() )
            r.verification = get( "verification" );

        rows.push_back( r );
    }

    return rows;
}


std::string RequirementsCsv( const json& aRows )
{
    auto q = []( const std::string& s )
    {
        std::string o = "\"";

        for( char c : s )
            o += c == '"' ? std::string( "\"\"" ) : std::string( 1, c );

        return o + "\"";
    };

    std::string out = "key,title,text,status,verification,links\n";

    for( const json& r : aRows )
    {
        std::string links;

        if( r.contains( "links" ) && r["links"].is_array() )
        {
            for( size_t i = 0; i < r["links"].size(); ++i )
                links += ( i ? "; " : "" ) + str( r["links"][i], "kind" ) + ":" + str( r["links"][i], "target" );
        }

        out += str( r, "key" ) + "," + q( str( r, "title" ) ) + "," + q( str( r, "text" ) ) + "," + str( r, "status" )
               + "," + q( str( r, "verification" ) ) + "," + q( links ) + "\n";
    }

    return out;
}

} // namespace ANALYSIS


DIALOG_REQUIREMENTS::DIALOG_REQUIREMENTS( PCB_EDIT_FRAME* aFrame, const wxString& aProjectId ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Requirements" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame ),
        m_projectId( aProjectId )
{
    m_server = COLLAB_SESSION::ServerUrl();
    m_token = COLLAB_AUTH::StoredToken( m_server );

    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );
    m_list = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 840 ), FromDIP( 300 ) ),
                             wxLC_REPORT | wxLC_SINGLE_SEL );
    m_list->AppendColumn( _( "Key" ), wxLIST_FORMAT_LEFT, FromDIP( 80 ) );
    m_list->AppendColumn( _( "Title" ), wxLIST_FORMAT_LEFT, FromDIP( 240 ) );
    m_list->AppendColumn( _( "Status" ), wxLIST_FORMAT_LEFT, FromDIP( 70 ) );
    m_list->AppendColumn( _( "Linked to" ), wxLIST_FORMAT_LEFT, FromDIP( 270 ) );
    m_list->AppendColumn( _( "Verification" ), wxLIST_FORMAT_LEFT, FromDIP( 160 ) );
    outer->Add( m_list, 1, wxEXPAND | wxALL, 8 );

    m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
    m_summary->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    outer->Add( m_summary, 0, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    wxBoxSizer* row = new wxBoxSizer( wxHORIZONTAL );
    m_add = new wxButton( this, wxID_ANY, _( "Add..." ) );
    m_edit = new wxButton( this, wxID_ANY, _( "Edit..." ) );
    m_link = new wxButton( this, wxID_ANY, _( "Link Selection" ) );
    m_delete = new wxButton( this, wxID_ANY, _( "Delete" ) );
    m_import = new wxButton( this, wxID_ANY, _( "Import CSV..." ) );
    m_export = new wxButton( this, wxID_ANY, _( "Export as CSV..." ) );

    for( wxButton* b : { m_add, m_edit, m_link, m_delete, m_import, m_export } )
        row->Add( b, 0, wxRIGHT, 4 );

    outer->Add( row, 0, wxALL, 8 );

    wxStdDialogButtonSizer* sdb = new wxStdDialogButtonSizer();
    sdb->AddButton( new wxButton( this, wxID_OK, _( "Close" ) ) );
    sdb->Realize();
    outer->Add( sdb, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    m_list->Bind( wxEVT_LIST_ITEM_SELECTED,
                  [this]( wxListEvent& aEvent )
                  {
                      m_picked = (int) aEvent.GetIndex();
                      buttons();

                      if( m_picked >= 0 && m_picked < (int) m_rows.size() )
                          highlight( m_rows[m_picked] );
                  } );
    m_list->Bind( wxEVT_LIST_ITEM_ACTIVATED,
                  [this]( wxListEvent& aEvent )
                  {
                      if( aEvent.GetIndex() >= 0 && aEvent.GetIndex() < (long) m_rows.size() )
                          edit( &m_rows[aEvent.GetIndex()] );
                  } );
    m_add->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { edit( nullptr ); } );
    m_edit->Bind( wxEVT_BUTTON,
                  [this]( wxCommandEvent& )
                  {
                      if( m_picked >= 0 )
                          edit( &m_rows[m_picked] );
                  } );
    m_link->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { linkSelection(); } );
    m_delete->Bind( wxEVT_BUTTON,
                    [this]( wxCommandEvent& )
                    {
                        if( m_picked < 0 )
                            return;

                        json r = m_rows[m_picked];

                        if( wxMessageBox( wxString::Format( _( "Delete %s?" ), u8( str( r, "key" ) ) ),
                                          _( "Requirements" ), wxYES_NO | wxICON_QUESTION, this )
                            != wxYES )
                            return;

                        if( call( wxS( "DELETE" ), wxString::Format( wxS( "/api/requirements/%lld" ),
                                                                     (long long) r.value( "id", 0LL ) ) ) )
                            load();
                    } );
    m_import->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { importCsv(); } );
    m_export->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { exportCsv(); } );

    Bind( wxEVT_CLOSE_WINDOW,
          [this]( wxCloseEvent& aEvent )
          {
              m_frame->GetToolManager()->RunAction( ACTIONS::selectionClear );
              aEvent.Skip();
          } );

    SetSizerAndFit( outer );
    Centre();
    load();
}


std::optional<json> DIALOG_REQUIREMENTS::call( const wxString& aMethod, const wxString& aPath, const json* aBody )
{
    wxBusyCursor             busy;
    COLLAB_REST::ERROR_INFO  err;
    std::optional<json>      r = COLLAB_REST::CallJson( m_server, m_token, aMethod, aPath, aBody, &err );

    if( !r )
        wxMessageBox( COLLAB_REST::DescribeError( err ), _( "Requirements" ), wxOK | wxICON_ERROR, this );

    return r;
}


void DIALOG_REQUIREMENTS::load()
{
    m_picked = -1;
    m_list->DeleteAllItems();
    std::optional<json> r = call( wxS( "GET" ), wxS( "/api/projects/" ) + m_projectId + wxS( "/requirements" ) );
    m_rows = r && r->contains( "requirements" ) && ( *r )["requirements"].is_array() ? ( *r )["requirements"]
                                                                                       : json::array();
    std::map<std::string, int> n;
    int                        unlinked = 0;

    for( const json& row : m_rows )
    {
        long     k = m_list->InsertItem( m_list->GetItemCount(), u8( str( row, "key" ) ) );
        wxString links;

        if( row.contains( "links" ) && row["links"].is_array() )
        {
            for( size_t i = 0; i < row["links"].size(); ++i )
                links << ( i ? wxS( "; " ) : wxS( "" ) ) << linkText( row["links"][i], false );

            unlinked += row["links"].empty() ? 1 : 0;
        }
        else
        {
            unlinked++;
        }

        std::string st = str( row, "status" );
        n[st]++;
        m_list->SetItem( k, 1, u8( str( row, "title" ) ) );
        m_list->SetItem( k, 2, u8( st ) );
        m_list->SetItem( k, 3, links );
        m_list->SetItem( k, 4, u8( str( row, "verification" ) ) );

        if( st == "met" )
            m_list->SetItemTextColour( k, wxColour( 26, 127, 55 ) );
        else if( st == "failed" )
            m_list->SetItemTextColour( k, wxColour( 209, 36, 47 ) );
    }

    if( m_rows.empty() )
        m_summary->SetLabel( r ? _( "No requirements yet. Add one, or import a CSV with the columns key, title, text, "
                                    "status." )
                               : wxString() );
    else
        m_summary->SetLabel( wxString::Format( _( "%zu requirements: %d met, %d waived, %d open, %d failed; %d not "
                                                  "linked to the design." ),
                                               m_rows.size(), n["met"], n["waived"], n["open"], n["failed"],
                                               unlinked ) );

    buttons();
}


void DIALOG_REQUIREMENTS::buttons()
{
    bool picked = m_picked >= 0 && m_picked < (int) m_rows.size();
    m_edit->Enable( picked );
    m_link->Enable( picked && !m_frame->GetCurrentSelection().Empty() );
    m_delete->Enable( picked );
    m_export->Enable( !m_rows.empty() );
}


void DIALOG_REQUIREMENTS::highlight( const json& aRow )
{
    std::set<wxString> refs;

    if( aRow.contains( "links" ) && aRow["links"].is_array() )
    {
        for( const json& l : aRow["links"] )
            if( str( l, "kind" ) == "ref" )
                refs.insert( u8( str( l, "target" ) ) );
    }

    EDA_ITEMS items;

    for( FOOTPRINT* fp : m_frame->GetBoard()->Footprints() )
        if( refs.count( fp->GetReference() ) )
            items.push_back( fp );

    m_frame->GetToolManager()->RunAction( ACTIONS::selectionClear );

    if( !items.empty() )
        m_frame->GetToolManager()->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );
}


void DIALOG_REQUIREMENTS::linkSelection()
{
    if( m_picked < 0 )
        return;

    json links = m_rows[m_picked].value( "links", json::array() );

    for( EDA_ITEM* it : m_frame->GetCurrentSelection() )
    {
        FOOTPRINT* fp = it->Type() == PCB_FOOTPRINT_T ? static_cast<FOOTPRINT*>( it )
                                                      : dynamic_cast<FOOTPRINT*>( it->GetParent() );

        if( !fp || fp->GetReference().IsEmpty() )
            continue;

        json l = { { "kind", "ref" }, { "target", s8( fp->GetReference() ) } };
        bool have = false;

        for( const json& x : links )
            have = have || ( str( x, "kind" ) == "ref" && str( x, "target" ) == str( l, "target" ) );

        if( !have )
            links.push_back( l );
    }

    json body = { { "links", links } };

    if( call( wxS( "PATCH" ), wxString::Format( wxS( "/api/requirements/%lld" ),
                                               (long long) m_rows[m_picked].value( "id", 0LL ) ),
              &body ) )
        load();
}


void DIALOG_REQUIREMENTS::edit( const json* aRow )
{
    DIALOG_SHIM dlg( this, wxID_ANY,
                     aRow ? wxString::Format( _( "Edit %s" ), u8( str( *aRow, "key" ) ) ) : _( "Add Requirement" ),
                     wxDefaultPosition, wxDefaultSize, wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER );
    wxBoxSizer*      outer = new wxBoxSizer( wxVERTICAL );
    wxFlexGridSizer* form = new wxFlexGridSizer( 2, 6, 8 );
    form->AddGrowableCol( 1 );
    wxTextCtrl* key = new wxTextCtrl( &dlg, wxID_ANY, aRow ? u8( str( *aRow, "key" ) ) : wxString() );
    key->SetHint( _( "next REQ-n" ) );
    key->Enable( !aRow );
    wxTextCtrl* title = new wxTextCtrl( &dlg, wxID_ANY, aRow ? u8( str( *aRow, "title" ) ) : wxString(),
                                        wxDefaultPosition, wxSize( FromDIP( 420 ), -1 ) );
    wxChoice* status = new wxChoice( &dlg, wxID_ANY );
    std::string st = aRow ? str( *aRow, "status" ) : "open";

    for( const auto& [id, label] : statuses() )
    {
        status->Append( label );

        if( id == st )
            status->SetSelection( status->GetCount() - 1 );
    }

    wxTextCtrl* verif = new wxTextCtrl( &dlg, wxID_ANY, aRow ? u8( str( *aRow, "verification" ) ) : wxString() );
    verif->SetHint( _( "test, analysis, inspection" ) );

    for( auto [label, ctrl] : std::vector<std::pair<wxString, wxWindow*>>{
                 { _( "Key:" ), key }, { _( "Title:" ), title }, { _( "Status:" ), status }, { _( "Verification:" ), verif } } )
    {
        form->Add( new wxStaticText( &dlg, wxID_ANY, label ), 0, wxALIGN_CENTER_VERTICAL );
        form->Add( ctrl, 1, wxEXPAND );
    }

    outer->Add( form, 0, wxEXPAND | wxALL, 8 );

    wxStaticBoxSizer* textBox = new wxStaticBoxSizer( wxVERTICAL, &dlg, _( "Text" ) );
    wxTextCtrl* text = new wxTextCtrl( textBox->GetStaticBox(), wxID_ANY, aRow ? u8( str( *aRow, "text" ) ) : wxString(),
                                       wxDefaultPosition, wxSize( -1, FromDIP( 80 ) ), wxTE_MULTILINE );
    textBox->Add( text, 1, wxEXPAND | wxALL, 4 );
    outer->Add( textBox, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    json links = aRow ? aRow->value( "links", json::array() ) : json::array();
    wxStaticBoxSizer* linkBox = new wxStaticBoxSizer( wxVERTICAL, &dlg, _( "Linked to" ) );
    wxWindow*         lb = linkBox->GetStaticBox();
    wxListCtrl*       linkList = new wxListCtrl( lb, wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 110 ) ),
                                                 wxLC_REPORT | wxLC_NO_HEADER | wxLC_SINGLE_SEL );
    linkList->AppendColumn( wxEmptyString, wxLIST_FORMAT_LEFT, FromDIP( 480 ) );
    wxBoxSizer* addRow = new wxBoxSizer( wxHORIZONTAL );
    wxChoice*   lk = new wxChoice( lb, wxID_ANY );

    for( const auto& [id, label] : linkKinds() )
        lk->Append( label );

    lk->SetSelection( 0 );
    wxTextCtrl* lt = new wxTextCtrl( lb, wxID_ANY );
    lt->SetHint( _( "U1, VBUS, a rule name..." ) );
    wxTextCtrl* ln = new wxTextCtrl( lb, wxID_ANY );
    ln->SetHint( _( "note" ) );
    wxButton* addLink = new wxButton( lb, wxID_ANY, _( "Add Link" ) );
    wxButton* remove = new wxButton( lb, wxID_ANY, _( "Remove" ) );
    addRow->Add( lk, 0, wxRIGHT, 4 );
    addRow->Add( lt, 1, wxRIGHT, 4 );
    addRow->Add( ln, 1, wxRIGHT, 4 );
    addRow->Add( addLink, 0, wxRIGHT, 4 );
    addRow->Add( remove, 0 );
    linkBox->Add( linkList, 1, wxEXPAND | wxALL, 4 );
    linkBox->Add( addRow, 0, wxEXPAND | wxALL, 4 );
    outer->Add( linkBox, 1, wxEXPAND | wxALL, 8 );

    auto showLinks = [&]()
    {
        linkList->DeleteAllItems();

        if( links.empty() )
            linkList->InsertItem( 0, _( "Not linked to the design yet." ) );

        for( size_t i = 0; i < links.size(); ++i )
            linkList->InsertItem( (long) i, linkText( links[i], true ) );
    };

    showLinks();
    addLink->Bind( wxEVT_BUTTON,
                   [&]( wxCommandEvent& )
                   {
                       std::string t = trim( s8( lt->GetValue() ) );

                       if( t.empty() )
                           return;

                       json l = { { "kind", linkKinds()[lk->GetSelection()].first }, { "target", t } };

                       if( !trim( s8( ln->GetValue() ) ).empty() )
                           l["note"] = trim( s8( ln->GetValue() ) );

                       links.push_back( l );
                       lt->Clear();
                       ln->Clear();
                       showLinks();
                   } );
    remove->Bind( wxEVT_BUTTON,
                  [&]( wxCommandEvent& )
                  {
                      long i = linkList->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );

                      if( i >= 0 && i < (long) links.size() )
                      {
                          links.erase( links.begin() + i );
                          showLinks();
                      }
                  } );

    wxStdDialogButtonSizer* sdb = new wxStdDialogButtonSizer();
    sdb->AddButton( new wxButton( &dlg, wxID_OK, aRow ? _( "OK" ) : _( "Add" ) ) );
    sdb->AddButton( new wxButton( &dlg, wxID_CANCEL ) );
    sdb->Realize();
    outer->Add( sdb, 0, wxEXPAND | wxALL, 8 );
    dlg.SetSizerAndFit( outer );
    dlg.Centre();

    while( true )
    {
        if( dlg.ShowModal() != wxID_OK )
            return;

        if( trim( s8( title->GetValue() ) ).empty() )
        {
            wxMessageBox( _( "A requirement needs a title." ), _( "Requirements" ), wxOK | wxICON_WARNING, &dlg );
            continue;
        }

        json body = { { "title", s8( title->GetValue() ) },
                      { "text", s8( text->GetValue() ) },
                      { "status", statuses()[std::max( 0, status->GetSelection() )].first },
                      { "verification", s8( verif->GetValue() ) },
                      { "links", links } };

        std::optional<json> r;

        if( aRow )
        {
            r = call( wxS( "PATCH" ), wxString::Format( wxS( "/api/requirements/%lld" ),
                                                       (long long) aRow->value( "id", 0LL ) ),
                      &body );
        }
        else
        {
            if( !trim( s8( key->GetValue() ) ).empty() )
                body["key"] = trim( s8( key->GetValue() ) );

            r = call( wxS( "POST" ), wxS( "/api/projects/" ) + m_projectId + wxS( "/requirements" ), &body );
        }

        if( r )
            break;
    }

    load();
}


void DIALOG_REQUIREMENTS::importCsv()
{
    wxFileDialog dlg( this, _( "Import Requirements" ), wxEmptyString, wxEmptyString,
                      _( "CSV files" ) + wxS( " (*.csv)|*.csv" ), wxFD_OPEN | wxFD_FILE_MUST_EXIST );

    if( dlg.ShowModal() != wxID_OK )
        return;

    wxFFile     f( dlg.GetPath(), wxS( "rb" ) );
    std::string text;

    if( f.IsOpened() )
    {
        text.resize( (size_t) f.Length() );
        f.Read( text.data(), text.size() );
    }

    std::string                    error;
    std::vector<ANALYSIS::REQ_ROW> rows = ANALYSIS::ParseRequirementsCsv( text, error );

    if( !error.empty() )
    {
        wxMessageBox( u8( error ), _( "Import Requirements" ), wxOK | wxICON_WARNING, this );
        return;
    }

    std::map<std::string, long long> have;

    for( const json& r : m_rows )
        have[str( r, "key" )] = r.value( "id", 0LL );

    int                      added = 0, updated = 0;
    std::vector<std::string> errs;
    wxBusyCursor             busy;

    for( const ANALYSIS::REQ_ROW& q : rows )
    {
        json body = { { "title", q.title } };

        if( q.text )
            body["text"] = *q.text;

        if( q.status )
            body["status"] = *q.status;

        if( q.verification )
            body["verification"] = *q.verification;

        COLLAB_REST::ERROR_INFO err;
        std::optional<json>     r;
        bool                    update = q.key && have.count( *q.key );

        if( update )
        {
            r = COLLAB_REST::CallJson( m_server, m_token, wxS( "PATCH" ),
                                       wxString::Format( wxS( "/api/requirements/%lld" ), have[*q.key] ), &body, &err );
        }
        else
        {
            if( q.key )
                body["key"] = *q.key;

            r = COLLAB_REST::CallJson( m_server, m_token, wxS( "POST" ),
                                       wxS( "/api/projects/" ) + m_projectId + wxS( "/requirements" ), &body, &err );
        }

        if( r )
            ( update ? updated : added )++;
        else
            errs.push_back( ( q.key ? *q.key : q.title ) + ": " + s8( COLLAB_REST::DescribeError( err ) ) );
    }

    load();
    wxString msg = wxString::Format( _( "%d added, %d updated." ), added, updated );

    for( size_t i = 0; i < errs.size() && i < 10; ++i )
        msg << wxS( "\n" ) << u8( errs[i] );

    wxMessageBox( msg, _( "Import Requirements" ), wxOK | wxICON_INFORMATION, this );
}


void DIALOG_REQUIREMENTS::exportCsv()
{
    wxFileDialog dlg( this, _( "Export Requirements" ), wxEmptyString, wxS( "requirements.csv" ),
                      _( "CSV files" ) + wxS( " (*.csv)|*.csv" ), wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    std::string text = ANALYSIS::RequirementsCsv( m_rows );
    wxFFile     f( dlg.GetPath(), wxS( "wb" ) );

    if( !f.IsOpened() || f.Write( text.data(), text.size() ) != text.size() )
        wxMessageBox( wxString::Format( _( "Cannot write %s." ), dlg.GetPath() ), _( "Export Requirements" ),
                      wxOK | wxICON_ERROR, this );
}
