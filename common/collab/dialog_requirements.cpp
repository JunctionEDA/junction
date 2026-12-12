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

#include <collab/dialog_requirements.h>

#include <algorithm>
#include <map>
#include <set>

#include <collab/collab_auth.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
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

json FetchAssertions( const wxString& aProjectId, wxString* aError )
{
    wxString                server = COLLAB_SESSION::ServerUrl();
    wxString                token = COLLAB_AUTH::StoredToken( server );
    COLLAB_REST::ERROR_INFO err;
    std::optional<json>     got = COLLAB_REST::CallJson( server, token, wxS( "GET" ),
                                                         wxS( "/api/projects/" ) + aProjectId + wxS( "/requirements" ), nullptr, &err );
    json                    list = json::array();

    if( !got )
    {
        if( aError )
            *aError = COLLAB_REST::DescribeError( err );

        return list;
    }

    if( got->contains( "requirements" ) && ( *got )["requirements"].is_array() )
    {
        for( const json& r : ( *got )["requirements"] )
        {
            std::string text = r.value( "assertion", std::string() );

            if( text.empty() )
                continue;

            json row = { { "id", r.value( "id", 0LL ) }, { "key", r.value( "key", std::string() ) }, { "text", text } };

            // what it was the last time, so a save can say which requirement an edit broke
            if( r.contains( "result" ) && r["result"].is_object() && r["result"].contains( "pass" ) && r["result"]["pass"].is_boolean() )
                row["was"] = r["result"]["pass"];

            list.push_back( row );
        }
    }

    return list;
}


void KeepAssertionResults( const wxString& aProjectId, const wxString& aDocId, const json& aRun )
{
    if( !aRun.is_object() || !aRun.contains( "results" ) || !aRun["results"].is_array() )
        return;

    json results = json::array();

    for( const json& r : aRun["results"] )
    {
        json lines = json::array();

        for( const json& l : r.value( "lines", json::array() ) )
        {
            json o = { { "line", l.value( "line", std::string() ) }, { "check", l.value( "check", std::string() ) },
                       { "pass", l.value( "pass", false ) },         { "unit", l.value( "unit", std::string() ) },
                       { "limit", l.value( "limit", std::string() ) }, { "detail", l.value( "detail", std::string() ) } };

            if( l.contains( "measured" ) )
                o["measured"] = l["measured"];

            lines.push_back( o );
        }

        results.push_back( { { "id", r.value( "id", 0LL ) }, { "pass", r.value( "pass", false ) }, { "lines", lines } } );
    }

    json body = json::object();
    body["results"] = results;

    if( !aDocId.IsEmpty() )
        body["docId"] = std::string( aDocId.ToUTF8() );

    // kept on a best effort: a viewer measures too, and is refused here
    wxString server = COLLAB_SESSION::ServerUrl();
    COLLAB_REST::CallJson( server, COLLAB_AUTH::StoredToken( server ), wxS( "POST" ),
                           wxS( "/api/projects/" ) + aProjectId + wxS( "/requirements/results" ), &body, nullptr );
}


json RunProjectAssertions( const wxString& aProjectId, const wxString& aDocId,
                           const std::function<json( const json& )>& aRun, wxString* aError )
{
    if( !aRun || aProjectId.IsEmpty() )
        return json();

    wxString err;
    json     list = FetchAssertions( aProjectId, &err );

    if( list.empty() )
    {
        if( aError )
            *aError = err;

        return json();
    }

    json rq = json::object();
    rq["assertions"] = list;
    json run = aRun( rq );

    if( !run.is_object() || !run.contains( "results" ) || !run["results"].is_array() )
    {
        if( aError )
            *aError = run.is_object() && run.contains( "error" ) && run["error"].is_string()
                              ? wxString::FromUTF8( run["error"].get<std::string>() )
                              : _( "The board engine could not measure the assertions." );

        return json();
    }

    KeepAssertionResults( aProjectId, aDocId, run );
    return run;
}

} // namespace ANALYSIS


/// "Pass 41.2 mm", "Fail 52.1 mm (1/2)", "not run yet", or "" for a requirement without an assertion.
static std::string checkText( const json& aRow )
{
    if( aRow.value( "assertion", std::string() ).empty() )
        return "";

    if( !aRow.contains( "result" ) || !aRow["result"].is_object() || !aRow["result"].contains( "lines" ) || !aRow["result"]["lines"].is_array()
        || aRow["result"]["lines"].empty() )
        return "not run yet";

    const json& lines = aRow["result"]["lines"];
    const json* show = &lines[0];
    int         bad = 0;

    for( const json& l : lines )
    {
        if( !l.value( "pass", false ) )
        {
            if( !bad )
                show = &l;

            bad++;
        }
    }

    std::string t = aRow["result"].value( "pass", false ) ? "Pass" : "Fail";

    if( show->contains( "measured" ) && ( *show )["measured"].is_number() )
    {
        char buf[48];
        snprintf( buf, sizeof( buf ), " %g", ( *show )["measured"].get<double>() );
        std::string unit = show->value( "unit", std::string() );
        t += buf + ( unit == "%" ? std::string( "%" ) : unit.empty() ? std::string() : " " + unit );
    }

    if( lines.size() > 1 )
        t += " (" + std::to_string( lines.size() - bad ) + "/" + std::to_string( lines.size() ) + ")";

    return t;
}


DIALOG_REQUIREMENTS::DIALOG_REQUIREMENTS( wxWindow* aParent, const wxString& aProjectId,
                                          REQUIREMENTS_HOST aHost ) :
        DIALOG_SHIM( aParent, wxID_ANY, _( "Requirements" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_host( std::move( aHost ) ),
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
    m_list->AppendColumn( _( "Verification" ), wxLIST_FORMAT_LEFT, FromDIP( 120 ) );
    m_list->AppendColumn( _( "Assertion" ), wxLIST_FORMAT_LEFT, FromDIP( 200 ) );
    m_list->AppendColumn( _( "Check" ), wxLIST_FORMAT_LEFT, FromDIP( 110 ) );
    outer->Add( m_list, 1, wxEXPAND | wxALL, 8 );

    // the lines of the picked requirement's assertion, each with what was measured
    m_detail = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 110 ) ), wxLC_REPORT | wxLC_SINGLE_SEL );
    m_detail->AppendColumn( _( "Check" ), wxLIST_FORMAT_LEFT, FromDIP( 300 ) );
    m_detail->AppendColumn( _( "Limit" ), wxLIST_FORMAT_LEFT, FromDIP( 120 ) );
    m_detail->AppendColumn( _( "Measured" ), wxLIST_FORMAT_LEFT, FromDIP( 100 ) );
    m_detail->AppendColumn( _( "Result" ), wxLIST_FORMAT_LEFT, FromDIP( 460 ) );
    outer->Add( m_detail, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 8 );
    m_detail->Hide();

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
    m_run = new wxButton( this, wxID_ANY, _( "Run Assertions" ) );

    for( wxButton* b : { m_add, m_edit, m_link, m_delete, m_run, m_import, m_export } )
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

                      showDetail();
                  } );
    m_run->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { runAssertions(); } );
    m_detail->Bind( wxEVT_LIST_ITEM_SELECTED,
                    [this]( wxListEvent& aEvent )
                    {
                        if( m_picked < 0 || m_picked >= (int) m_rows.size() || !m_host.showItems )
                            return;

                        auto it = m_fresh.find( m_rows[m_picked].value( "id", 0LL ) );

                        if( it == m_fresh.end() || aEvent.GetIndex() < 0 || aEvent.GetIndex() >= (long) it->second.size() )
                            return;

                        const json&              l = it->second[aEvent.GetIndex()];
                        std::vector<std::string> ids;

                        if( l.contains( "ids" ) && l["ids"].is_array() )
                            for( const json& id : l["ids"] )
                                if( id.is_string() )
                                    ids.push_back( id.get<std::string>() );

                        std::optional<std::pair<double, double>> at;

                        if( l.contains( "at" ) && l["at"].is_array() && l["at"].size() == 2 )
                            at = std::make_pair( l["at"][0].get<double>(), l["at"][1].get<double>() );

                        m_host.showItems( ids, at );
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
              if( m_host.showRefs )
                  m_host.showRefs( {} );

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
        std::string as = str( row, "assertion" );
        std::replace( as.begin(), as.end(), '\n', ';' );
        m_list->SetItem( k, 5, u8( as ) );
        m_list->SetItem( k, 6, u8( checkText( row ) ) );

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
    m_link->Enable( picked && m_host.selectedRefs && !m_host.selectedRefs().empty() );
    m_delete->Enable( picked );
    m_export->Enable( !m_rows.empty() );

    bool any = false;

    for( const json& row : m_rows )
        any = any || !str( row, "assertion" ).empty();

    m_run->Enable( any && !!m_host.runAssertions );
}


void DIALOG_REQUIREMENTS::showDetail()
{
    m_detail->DeleteAllItems();
    bool show = m_picked >= 0 && m_picked < (int) m_rows.size() && !str( m_rows[m_picked], "assertion" ).empty();

    if( show != m_detail->IsShown() )
    {
        m_detail->Show( show );
        Layout();
    }

    if( !show )
        return;

    const json& row = m_rows[m_picked];
    auto        it = m_fresh.find( row.value( "id", 0LL ) );
    json        lines = it != m_fresh.end() ? it->second
                        : row.contains( "result" ) && row["result"].is_object() && row["result"].contains( "lines" ) ? row["result"]["lines"]
                                                                                                                         : json::array();

    if( lines.empty() )
    {
        m_detail->InsertItem( 0, m_host.runAssertions ? _( "Not measured yet: Run Assertions." )
                                                      : _( "Not measured yet: open the board and choose Run Assertions." ) );
        return;
    }

    for( const json& l : lines )
    {
        long        k = m_detail->InsertItem( m_detail->GetItemCount(), u8( str( l, "line" ) ) );
        bool        pass = l.value( "pass", false );
        std::string unit = str( l, "unit" );
        m_detail->SetItem( k, 1, u8( str( l, "limit" ) ) );

        if( l.contains( "measured" ) && l["measured"].is_number() )
            m_detail->SetItem( k, 2, wxString::Format( wxS( "%g" ), l["measured"].get<double>() ) + ( unit == "%" ? wxS( "%" ) : unit.empty() ? wxS( "" ) : wxS( " " ) + u8( unit ) ) );

        m_detail->SetItem( k, 3, ( pass ? _( "Pass" ) : _( "Fail" ) ) + ( str( l, "detail" ).empty() ? wxString() : wxS( ": " ) + u8( str( l, "detail" ) ) ) );
        m_detail->SetItemTextColour( k, pass ? wxColour( 26, 127, 55 ) : wxColour( 209, 36, 47 ) );
    }
}


void DIALOG_REQUIREMENTS::runAssertions()
{
    if( !m_host.runAssertions )
    {
        wxMessageBox( _( "Assertions are measured on the board: open the board, then Inspect > Requirements... and Run Assertions." ),
                      _( "Requirements" ), wxOK | wxICON_INFORMATION, this );
        return;
    }

    wxBusyCursor busy;
    wxString     err;
    json         run = ANALYSIS::RunProjectAssertions( m_projectId, wxString(), m_host.runAssertions, &err );

    if( run.is_null() )
    {
        wxMessageBox( err.IsEmpty() ? _( "No requirement carries an assertion yet." ) : err, _( "Requirements" ), wxOK | wxICON_INFORMATION, this );
        return;
    }

    long long keep = m_picked >= 0 && m_picked < (int) m_rows.size() ? m_rows[m_picked].value( "id", 0LL ) : -1;
    m_fresh.clear();

    for( const json& r : run["results"] )
        m_fresh[r.value( "id", 0LL )] = r.value( "lines", json::array() );

    load();

    for( size_t i = 0; i < m_rows.size(); i++ )
    {
        if( m_rows[i].value( "id", 0LL ) == keep )
        {
            m_list->SetItemState( (long) i, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );
            m_list->EnsureVisible( (long) i );
        }
    }

    m_summary->SetLabel( wxString::Format( _( "%d of %d assertions pass. " ), run.value( "passed", 0 ), run.value( "passed", 0 ) + run.value( "failed", 0 ) )
                         + m_summary->GetLabel() );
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

    if( m_host.showRefs )
        m_host.showRefs( refs );
}


void DIALOG_REQUIREMENTS::linkSelection()
{
    if( m_picked < 0 )
        return;

    json links = m_rows[m_picked].value( "links", json::array() );

    for( const wxString& ref : m_host.selectedRefs ? m_host.selectedRefs() : std::vector<wxString>() )
    {
        if( ref.IsEmpty() )
            continue;

        json l = { { "kind", "ref" }, { "target", s8( ref ) } };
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

    wxStaticBoxSizer* assertBox = new wxStaticBoxSizer( wxVERTICAL, &dlg, _( "Assertion" ) );
    wxTextCtrl* assertion = new wxTextCtrl( assertBox->GetStaticBox(), wxID_ANY, aRow ? u8( str( *aRow, "assertion" ) ) : wxString(),
                                            wxDefaultPosition, wxSize( -1, FromDIP( 60 ) ), wxTE_MULTILINE );
    assertion->SetHint( wxS( "length USB_DP USB_DN <= 50 mm" ) );
    wxStaticText* assertNote = new wxStaticText( assertBox->GetStaticBox(), wxID_ANY,
            _( "One check per line, measured on the board: length, match, impedance, decap, ir_drop, vias, width, routed, distance." ) );
    assertNote->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    assertBox->Add( assertion, 1, wxEXPAND | wxALL, 4 );
    assertBox->Add( assertNote, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 4 );
    outer->Add( assertBox, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 8 );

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

        // the engine reads the assertion before it is kept: a line it cannot read would fail for ever
        if( m_host.runAssertions && !trim( s8( assertion->GetValue() ) ).empty() )
        {
            json prq = json::object();
            prq["parse"] = s8( assertion->GetValue() );
            json     parsed = m_host.runAssertions( prq );
            wxString bad;

            if( parsed.is_object() && parsed.contains( "errors" ) )
                for( const json& e : parsed["errors"] )
                    bad << wxS( "\"" ) << u8( str( e, "line" ) ) << wxS( "\": " ) << u8( str( e, "message" ) ) << wxS( "\n" );

            if( !bad.IsEmpty() )
            {
                wxMessageBox( bad, _( "Requirements" ), wxOK | wxICON_WARNING, &dlg );
                continue;
            }
        }

        json body = { { "title", s8( title->GetValue() ) },
                      { "assertion", s8( assertion->GetValue() ) },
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
