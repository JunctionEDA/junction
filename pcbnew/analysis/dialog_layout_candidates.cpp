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

#include "dialog_layout_candidates.h"
#include "analysis_json.h"
#include "dialog_tools_menu.h"   // ApplyPlacements

#include <algorithm>
#include <cmath>
#include <memory>

#include <board.h>
#include <collab/collab_auth.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
#include <collab/pcb_collab_sync.h>
#include <footprint.h>
#include <pcb_edit_frame.h>
#include <wx/button.h>
#include <wx/choice.h>
#include <wx/dcbuffer.h>
#include <wx/graphics.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/panel.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/spinctrl.h>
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


double numOf( wxTextCtrl* aCtrl, double aDefault )
{
    double v = aDefault;
    wxString t = aCtrl->GetValue();
    t.Replace( wxS( "," ), wxS( "." ) );
    return t.ToCDouble( &v ) ? v : aDefault;
}


std::vector<ANALYSIS::PLACEMENT> placementsOf( const json& aCandidate )
{
    std::vector<ANALYSIS::PLACEMENT> out;

    for( const json& p : aCandidate.value( "placements", json::array() ) )
    {
        ANALYSIS::PLACEMENT pl;
        pl.ref = p.value( "ref", std::string() );
        pl.id = p.value( "id", std::string() );
        pl.side = p.value( "side", std::string( "front" ) );
        pl.group = p.value( "group", std::string() );
        pl.x = p.value( "x", 0.0 );
        pl.y = p.value( "y", 0.0 );
        pl.rot = p.value( "rot", 0.0 );
        out.push_back( pl );
    }

    return out;
}


/// The wire changes that move the footprints to the placements, made on copies: the board is not touched.
/// The same steps as ANALYSIS::ApplyPlacements (flip, turn, move).
json placementChanges( BOARD* aBoard, const std::vector<ANALYSIS::PLACEMENT>& aPlacements )
{
    json changes = json::array();

    for( const ANALYSIS::PLACEMENT& pl : aPlacements )
    {
        FOOTPRINT* fp = nullptr;

        for( FOOTPRINT* f : aBoard->Footprints() )
        {
            if( f->m_Uuid.AsStdString() == pl.id )
            {
                fp = f;
                break;
            }
        }

        if( !fp )
            continue;

        VECTOR2I to( pcbIUScale.mmToIU( pl.x ), pcbIUScale.mmToIU( pl.y ) );
        bool     back = fp->GetLayer() == B_Cu;
        bool     flip = ( pl.side == "back" ) != back;
        double   now = fp->GetOrientation().Normalize().AsDegrees();
        double   d = std::fmod( std::fmod( pl.rot - now, 360 ) + 360, 360 );
        bool     turn = d > 1e-9 && d < 360 - 1e-9;

        if( !flip && !turn && fp->GetPosition() == to )
            continue;

        std::unique_ptr<FOOTPRINT> copy( static_cast<FOOTPRINT*>( fp->Clone() ) );
        copy->SetParent( aBoard );

        if( flip )
            copy->Flip( copy->GetPosition(), FLIP_DIRECTION::LEFT_RIGHT );

        copy->SetOrientationDegrees( pl.rot );
        copy->SetPosition( to );
        changes.push_back( PCB_COLLAB::WholeItemChange( copy.get(), "MODIFIED" ) );
    }

    return changes;
}

} // namespace


DIALOG_LAYOUT_CANDIDATES::DIALOG_LAYOUT_CANDIDATES( PCB_EDIT_FRAME* aFrame, std::vector<std::string> aSelectedRefs,
                                                    const wxString& aProjectId, const wxString& aDocId ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Layout Candidates" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame ),
        m_selected( std::move( aSelectedRefs ) ),
        m_projectId( aProjectId ),
        m_docId( aDocId )
{
    wxBoxSizer* top = new wxBoxSizer( wxVERTICAL );
    wxBoxSizer* opts = new wxBoxSizer( wxHORIZONTAL );
    auto        label = [&]( const wxString& aText )
    {
        opts->Add( new wxStaticText( this, wxID_ANY, aText ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    };

    label( _( "Place:" ) );
    m_scope = new wxChoice( this, wxID_ANY );
    m_scope->Append( wxString::Format( _( "All unlocked footprints (%d)" ), (int) aFrame->GetBoard()->Footprints().size() ) );

    if( m_selected.size() > 1 )
    {
        m_scope->Append( wxString::Format( _( "Selected footprints (%d)" ), (int) m_selected.size() ) );
        m_scope->SetSelection( 1 );
    }
    else
    {
        m_scope->SetSelection( 0 );
    }

    opts->Add( m_scope, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 12 );
    label( _( "Candidates:" ) );
    m_count = new wxSpinCtrl( this, wxID_ANY, wxS( "4" ), wxDefaultPosition, FromDIP( wxSize( 60, -1 ) ), wxSP_ARROW_KEYS, 2, 12, 4 );
    opts->Add( m_count, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 12 );
    label( _( "Spacing (mm):" ) );
    m_spacing = new wxTextCtrl( this, wxID_ANY, wxS( "0.5" ), wxDefaultPosition, FromDIP( wxSize( 55, -1 ) ) );
    opts->Add( m_spacing, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 12 );
    label( _( "Seed:" ) );
    m_seed = new wxSpinCtrl( this, wxID_ANY, wxS( "1" ), wxDefaultPosition, FromDIP( wxSize( 70, -1 ) ), wxSP_ARROW_KEYS, 1, 9999, 1 );
    opts->Add( m_seed, 0, wxALIGN_CENTER_VERTICAL );
    top->Add( opts, 0, wxEXPAND | wxALL, 10 );

    wxBoxSizer* wrow = new wxBoxSizer( wxHORIZONTAL );
    wrow->Add( new wxStaticText( this, wxID_ANY, _( "Weights:" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 8 );
    const wxString wl[4] = { _( "length to route" ), _( "crossings" ), _( "congestion" ), _( "area" ) };

    for( int i = 0; i < 4; i++ )
    {
        wrow->Add( new wxStaticText( this, wxID_ANY, wl[i] ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
        m_weights[i] = new wxTextCtrl( this, wxID_ANY, wxS( "1" ), wxDefaultPosition, FromDIP( wxSize( 45, -1 ) ) );
        wrow->Add( m_weights[i], 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 12 );
    }

    wrow->AddStretchSpacer();
    m_generate = new wxButton( this, wxID_ANY, _( "Generate" ) );
    wrow->Add( m_generate, 0, wxALIGN_CENTER_VERTICAL );
    top->Add( wrow, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10 );

    m_list = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, FromDIP( wxSize( 900, 170 ) ), wxLC_REPORT | wxLC_SINGLE_SEL );
    m_list->EnableCheckBoxes( true );
    const wxString heads[] = { _( "Candidate" ), _( "Score" ), _( "How" ), _( "To route (mm)" ), _( "Crossings" ), _( "Busiest spot" ),
                               _( "Over capacity" ), _( "Clashes" ), _( "Off board" ), _( "Area (mm²)" ), _( "Branch" ) };
    const int      widths[] = { 95, 55, 190, 90, 75, 85, 95, 60, 70, 80, 90 };

    for( int i = 0; i < 11; i++ )
        m_list->AppendColumn( heads[i], i == 0 || i == 2 || i == 10 ? wxLIST_FORMAT_LEFT : wxLIST_FORMAT_RIGHT, FromDIP( widths[i] ) );

    top->Add( m_list, 0, wxEXPAND | wxLEFT | wxRIGHT, 10 );

    // ---- side by side: the board as it stands, and the picked candidate
    wxBoxSizer* mid = new wxBoxSizer( wxHORIZONTAL );

    for( int i = 0; i < 2; i++ )
    {
        wxBoxSizer*   col = new wxBoxSizer( wxVERTICAL );
        wxStaticText* t = new wxStaticText( this, wxID_ANY, i == 0 ? _( "Board now" ) : _( "Candidate" ) );
        wxPanel*      p = new wxPanel( this, wxID_ANY, wxDefaultPosition, FromDIP( wxSize( 440, 300 ) ) );
        p->SetBackgroundStyle( wxBG_STYLE_PAINT );
        col->Add( t, 0, wxBOTTOM, 2 );
        col->Add( p, 1, wxEXPAND );
        mid->Add( col, 1, wxEXPAND | ( i == 0 ? wxRIGHT : 0 ), 8 );

        if( i == 0 )
            m_now = p;
        else
        {
            m_cand = p;
            m_candLabel = t;
        }
    }

    top->Add( mid, 1, wxEXPAND | wxALL, 10 );

    m_status = new wxStaticText( this, wxID_ANY, _( "Generate runs Auto Place several ways and scores each result. Nothing on the board "
                                                    "changes until you apply one." ) );
    top->Add( m_status, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10 );

    wxBoxSizer* row = new wxBoxSizer( wxHORIZONTAL );
    m_apply = new wxButton( this, wxID_ANY, _( "Apply to Board" ) );
    m_branches = new wxButton( this, wxID_ANY, _( "Save Ticked as Branches" ) );
    m_open = new wxButton( this, wxID_ANY, _( "Open Branch in Browser" ) );
    row->Add( m_apply, 0, wxRIGHT, 8 );
    row->Add( m_branches, 0, wxRIGHT, 8 );
    row->Add( m_open, 0 );
    row->AddStretchSpacer();
    row->Add( new wxButton( this, wxID_CANCEL, _( "Close" ) ), 0 );
    top->Add( row, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10 );

    if( m_projectId.IsEmpty() )
        m_branches->SetToolTip( _( "Branches are kept for online projects: open the board from Online Projects (or share it)" ) );

    SetSizer( top );
    top->SetSizeHints( this );

    m_generate->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { generate(); } );
    m_apply->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { apply(); } );
    m_branches->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { saveBranches(); } );
    m_open->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { openBranch(); } );
    m_list->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& e )
                  {
                      m_pick = (int) e.GetIndex() - 1;   // row 0 is the board as it stands
                      const json* c = picked();
                      m_candLabel->SetLabel( c ? wxString::Format( _( "Layout %s (%s)" ), u8( c->value( "name", std::string() ) ),
                                                                   u8( c->value( "choice", std::string() ) ) )
                                               : _( "Candidate" ) );
                      m_cand->Refresh();
                      buttons();
                  } );
    m_list->Bind( wxEVT_LIST_ITEM_CHECKED, [this]( wxListEvent& e )
                  {
                      if( e.GetIndex() == 0 )
                          m_list->CheckItem( 0, false );   // the board itself is not a candidate

                      buttons();
                  } );
    m_list->Bind( wxEVT_LIST_ITEM_UNCHECKED, [this]( wxListEvent& ) { buttons(); } );
    m_now->Bind( wxEVT_PAINT, [this]( wxPaintEvent& )
                 {
                     paint( m_now, m_answer.is_object() && m_answer.contains( "current" ) ? m_answer["current"].value( "preview", json() ) : json() );
                 } );
    m_cand->Bind( wxEVT_PAINT, [this]( wxPaintEvent& )
                  {
                      const json* c = picked();
                      paint( m_cand, c ? c->value( "preview", json() ) : json() );
                  } );

    buttons();
    Centre();
}


const json* DIALOG_LAYOUT_CANDIDATES::picked() const
{
    if( !m_answer.is_object() || !m_answer.contains( "candidates" ) || m_pick < 0 || m_pick >= (int) m_answer["candidates"].size() )
        return nullptr;

    return &m_answer["candidates"][m_pick];
}


void DIALOG_LAYOUT_CANDIDATES::buttons()
{
    const json* c = picked();
    bool        ticked = false;

    for( long i = 1; i < m_list->GetItemCount(); i++ )
        ticked = ticked || m_list->IsItemChecked( i );

    m_apply->Enable( c != nullptr );
    m_branches->Enable( ticked && !m_projectId.IsEmpty() );
    m_open->Enable( c && m_branchOf.count( c->value( "name", std::string() ) ) );
}


void DIALOG_LAYOUT_CANDIDATES::generate()
{
    json rq = { { "kind", "layout_candidates" },
                { "count", m_count->GetValue() },
                { "seed", m_seed->GetValue() },
                { "spacing", std::max( 0.0, numOf( m_spacing, 0.5 ) ) },
                { "weights",
                  { { "ratsnest", numOf( m_weights[0], 1 ) },
                    { "crossings", numOf( m_weights[1], 1 ) },
                    { "congestion", numOf( m_weights[2], 1 ) },
                    { "area", numOf( m_weights[3], 1 ) } } } };

    if( m_scope->GetSelection() == 1 )
    {
        json fps = json::array();

        for( const std::string& ref : m_selected )
            fps.push_back( { { "ref", ref } } );

        rq["footprints"] = fps;
    }

    json a;

    {
        wxBusyCursor busy;
        m_status->SetLabel( _( "Placing..." ) );
        m_status->Update();
        a = ANALYSIS::RunAnalysisJson( m_frame->GetBoard(), rq );
    }

    if( !a.is_object() || a.contains( "error" ) || !a.contains( "candidates" ) )
    {
        m_status->SetLabel( a.is_object() && a.contains( "error" ) ? u8( a["error"].get<std::string>() ) : _( "No candidate could be placed." ) );
        return;
    }

    m_answer = a;
    m_branchOf.clear();
    m_pick = m_answer["candidates"].empty() ? -1 : 0;
    fill();

    if( m_pick >= 0 )
    {
        const json& b = m_answer["candidates"][0];
        const json& bm = b["metrics"];
        const json& cm = m_answer["current"]["metrics"];
        m_status->SetLabel( wxString::Format( _( "%d candidates, best first. Layout %s leaves %.0f mm to route with %d crossings (the board "
                                                 "now: %.0f mm, %d crossings). Red cells are where routing would be tight." ),
                                              (int) m_answer["candidates"].size(), u8( b.value( "name", std::string() ) ),
                                              bm.value( "ratsnest", 0.0 ), bm.value( "crossings", 0 ), cm.value( "ratsnest", 0.0 ),
                                              cm.value( "crossings", 0 ) ) );
        m_list->SetItemState( 1, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );
    }

    m_now->Refresh();
    m_cand->Refresh();
    buttons();
}


void DIALOG_LAYOUT_CANDIDATES::fill()
{
    m_list->DeleteAllItems();

    auto addRow = [&]( const wxString& aName, const wxString& aHow, const json& aRow, const std::string& aCandidate )
    {
        const json& m = aRow["metrics"];
        long        k = m_list->InsertItem( m_list->GetItemCount(), aName );
        m_list->SetItem( k, 1, wxString::Format( wxS( "%g" ), aRow.value( "score", 0.0 ) ) );
        m_list->SetItem( k, 2, aHow );
        m_list->SetItem( k, 3, wxString::Format( wxS( "%.0f" ), m.value( "ratsnest", 0.0 ) ) );
        m_list->SetItem( k, 4, wxString::Format( wxS( "%d" ), m.value( "crossings", 0 ) ) );
        m_list->SetItem( k, 5, wxString::Format( wxS( "%.0f %%" ), m.value( "peak", 0.0 ) * 100 ) );
        m_list->SetItem( k, 6, wxString::Format( wxS( "%.1f %%" ), m.value( "overflow", 0.0 ) ) );
        m_list->SetItem( k, 7, wxString::Format( wxS( "%d" ), m.value( "clashes", 0 ) ) );
        m_list->SetItem( k, 8, wxString::Format( wxS( "%d" ), m.value( "outside", 0 ) ) );
        m_list->SetItem( k, 9, wxString::Format( wxS( "%.0f" ), m.value( "area", 0.0 ) ) );

        if( m_branchOf.count( aCandidate ) )
            m_list->SetItem( k, 10, _( "saved" ) );
    };

    addRow( _( "Board now" ), _( "as it stands" ), m_answer["current"], "" );
    m_list->SetItemTextColour( 0, wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );

    for( const json& c : m_answer["candidates"] )
    {
        addRow( wxString::Format( wxS( "%d. " ), c.value( "rank", 0 ) ) + _( "Layout" ) + wxS( " " ) + u8( c.value( "name", std::string() ) ),
                u8( c.value( "choice", std::string() ) ), c, c.value( "name", std::string() ) );
    }
}


void DIALOG_LAYOUT_CANDIDATES::paint( wxPanel* aPanel, const json& p )
{
    wxAutoBufferedPaintDC dc( aPanel );
    wxColour              bg = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW );
    wxColour              ink = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT );
    dc.SetBackground( wxBrush( bg ) );
    dc.Clear();

    if( !p.is_object() || !p.contains( "box" ) || p["box"].size() != 4 )
        return;

    std::unique_ptr<wxGraphicsContext> gc( wxGraphicsContext::Create( dc ) );

    if( !gc )
        return;

    double x0 = p["box"][0].get<double>(), y0 = p["box"][1].get<double>(), x1 = p["box"][2].get<double>(), y1 = p["box"][3].get<double>();

    for( const json& q : p.value( "parts", json::array() ) )
    {
        for( size_t i = 2; i + 1 < q.size(); i += 2 )
        {
            x0 = std::min( x0, q[i].get<double>() );
            x1 = std::max( x1, q[i].get<double>() );
            y0 = std::min( y0, q[i + 1].get<double>() );
            y1 = std::max( y1, q[i + 1].get<double>() );
        }
    }

    wxSize sz = aPanel->GetClientSize();

    if( x1 <= x0 || y1 <= y0 || sz.x < 20 || sz.y < 20 )
        return;

    double s = std::min( ( sz.x - 16 ) / ( x1 - x0 ), ( sz.y - 16 ) / ( y1 - y0 ) );
    double ox = ( sz.x - ( x1 - x0 ) * s ) / 2 - x0 * s, oy = ( sz.y - ( y1 - y0 ) * s ) / 2 - y0 * s;
    auto   X = [&]( double x ) { return x * s + ox; };
    auto   Y = [&]( double y ) { return y * s + oy; };

    // where routing would be tight
    gc->SetPen( *wxTRANSPARENT_PEN );

    for( const json& c : p.value( "hot", json::array() ) )
    {
        if( c.size() < 4 )
            continue;

        double alpha = std::min( 0.55, 0.12 + 0.3 * ( c[3].get<double>() - 0.5 ) );
        gc->SetBrush( wxBrush( wxColour( 220, 50, 40, (unsigned char) ( alpha * 255 ) ) ) );
        gc->DrawRectangle( X( c[0].get<double>() ), Y( c[1].get<double>() ), c[2].get<double>() * s, c[2].get<double>() * s );
    }

    // the board's edge
    gc->SetBrush( *wxTRANSPARENT_BRUSH );
    gc->SetPen( wxPen( ink, 1 ) );
    const json outline = m_answer.is_object() ? m_answer.value( "outline", json::array() ) : json::array();

    if( outline.size() >= 3 )
    {
        wxGraphicsPath path = gc->CreatePath();

        for( size_t i = 0; i < outline.size(); i++ )
        {
            if( i )
                path.AddLineToPoint( X( outline[i][0].get<double>() ), Y( outline[i][1].get<double>() ) );
            else
                path.MoveToPoint( X( outline[i][0].get<double>() ), Y( outline[i][1].get<double>() ) );
        }

        path.CloseSubpath();
        gc->StrokePath( path );
    }
    else
    {
        gc->DrawRectangle( X( p["box"][0].get<double>() ), Y( p["box"][1].get<double>() ),
                           ( p["box"][2].get<double>() - p["box"][0].get<double>() ) * s,
                           ( p["box"][3].get<double>() - p["box"][1].get<double>() ) * s );
    }

    // what is left to route
    gc->SetPen( wxPen( wxColour( 60, 130, 240, 140 ), 1 ) );

    for( const json& l : p.value( "lines", json::array() ) )
    {
        if( l.size() == 4 )
            gc->StrokeLine( X( l[0].get<double>() ), Y( l[1].get<double>() ), X( l[2].get<double>() ), Y( l[3].get<double>() ) );
    }

    // the parts: front solid, back dashed
    for( const json& q : p.value( "parts", json::array() ) )
    {
        if( q.size() < 10 )
            continue;

        bool           back = q[1].get<int>() != 0;
        wxGraphicsPath path = gc->CreatePath();

        for( size_t i = 2; i + 1 < q.size(); i += 2 )
        {
            if( i == 2 )
                path.MoveToPoint( X( q[i].get<double>() ), Y( q[i + 1].get<double>() ) );
            else
                path.AddLineToPoint( X( q[i].get<double>() ), Y( q[i + 1].get<double>() ) );
        }

        path.CloseSubpath();
        gc->SetBrush( wxBrush( back ? wxColour( 90, 110, 200, 26 ) : wxColour( 200, 60, 50, 30 ) ) );
        gc->SetPen( wxPen( back ? wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) : ink, 1, back ? wxPENSTYLE_SHORT_DASH : wxPENSTYLE_SOLID ) );
        gc->DrawPath( path );
    }
}


void DIALOG_LAYOUT_CANDIDATES::apply()
{
    const json* c = picked();

    if( !c )
        return;

    int moved = ANALYSIS::ApplyPlacements( m_frame, placementsOf( *c ) );
    m_frame->ShowInfoBarMsg( wxString::Format( _( "Layout %s applied: %d footprints moved, %.0f mm left to route" ),
                                               u8( c->value( "name", std::string() ) ), moved,
                                               ( *c )["metrics"].value( "ratsnest", 0.0 ) ) );

    // the board changed under the candidates: the row to beat is now this one
    m_status->SetLabel( _( "Applied. Edit > Undo takes it back; Generate again scores the board as it now stands." ) );
}


void DIALOG_LAYOUT_CANDIDATES::saveBranches()
{
    if( m_projectId.IsEmpty() || !m_answer.is_object() )
        return;

    wxString server = COLLAB_SESSION::ServerUrl();
    wxString token = COLLAB_AUTH::StoredToken( server );
    wxString made, errors;
    wxBusyCursor busy;

    for( long i = 1; i < m_list->GetItemCount(); i++ )
    {
        if( !m_list->IsItemChecked( i ) || i - 1 >= (long) m_answer["candidates"].size() )
            continue;

        const json& c = m_answer["candidates"][i - 1];
        std::string cname = c.value( "name", std::string() );

        if( m_branchOf.count( cname ) )
            continue;

        json changes = placementChanges( m_frame->GetBoard(), placementsOf( c ) );

        if( changes.empty() )
        {
            errors << wxString::Format( _( "Layout %s moves nothing. " ), u8( cname ) );
            continue;
        }

        const json& m = c["metrics"];
        std::string description = "Layout candidate " + cname + " (" + c.value( "choice", std::string() ) + "): score "
                                  + std::string( wxString::Format( wxS( "%g" ), c.value( "score", 0.0 ) ).ToUTF8() ) + ", "
                                  + std::to_string( (int) std::lround( m.value( "ratsnest", 0.0 ) ) ) + " mm to route, "
                                  + std::to_string( m.value( "crossings", 0 ) ) + " crossings, busiest spot "
                                  + std::to_string( (int) std::lround( m.value( "peak", 0.0 ) * 100 ) ) + " %, "
                                  + std::to_string( m.value( "clashes", 0 ) ) + " clashes.";
        std::optional<json>     r;
        COLLAB_REST::ERROR_INFO err;
        std::string             name = "Layout " + cname;

        for( int n = 1; n < 30 && !r; n++ )
        {
            json edit = json::object();
            edit["docId"] = std::string( m_docId.ToUTF8() );
            edit["changes"] = changes;
            json body = json::object();
            body["name"] = name;
            body["description"] = description;
            body["edits"] = json::array();
            body["edits"].push_back( edit );
            err = COLLAB_REST::ERROR_INFO();
            r = COLLAB_REST::CallJson( server, token, wxS( "POST" ), wxS( "/api/projects/" ) + m_projectId + wxS( "/branches" ), &body, &err );

            if( !r && err.status == 409 )
                name = "Layout " + cname + " (" + std::to_string( n + 1 ) + ")";
            else if( !r )
                break;
        }

        if( !r )
        {
            errors << wxString::Format( _( "Layout %s: %s " ), u8( cname ), COLLAB_REST::DescribeError( err ) );
            continue;
        }

        m_branchOf[cname] = r->value( "projectId", std::string() );
        m_list->SetItem( i, 10, _( "saved" ) );
        m_list->CheckItem( i, false );
        made << ( made.IsEmpty() ? wxS( "" ) : wxS( ", " ) ) << u8( name );
    }

    m_status->SetLabel( ( made.IsEmpty() ? wxString() : wxString::Format( _( "Saved as branches: %s. Open one in the browser to route and compare "
                                                                             "it, or merge it from History > Branches. " ), made ) )
                        + errors );
    buttons();
}


void DIALOG_LAYOUT_CANDIDATES::openBranch()
{
    const json* c = picked();

    if( !c )
        return;

    auto it = m_branchOf.find( c->value( "name", std::string() ) );

    if( it != m_branchOf.end() )
        wxLaunchDefaultBrowser( COLLAB_SESSION::ServerUrl() + wxS( "/p/" ) + u8( it->second ) + wxS( "/edit" ) );
}
