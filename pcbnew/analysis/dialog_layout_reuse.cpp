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

#include "dialog_layout_reuse.h"
#include "analysis_json.h"

#include <algorithm>
#include <cmath>
#include <fstream>
#include <sstream>

#include <board.h>
#include <board_commit.h>
#include <collab/collab_auth.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
#include <footprint.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_edit_frame.h>
#include <pcb_track.h>
#include <pcbnew_settings.h>
#include <string_utils.h>
#include <wx/busyinfo.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/dcbuffer.h>
#include <wx/filedlg.h>
#include <wx/filename.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/panel.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>

using json = nlohmann::json;

namespace
{

wxString w( const std::string& s ) { return wxString::FromUTF8( s ); }
std::string u8( const wxString& s ) { return std::string( s.ToUTF8() ); }
int nm( double v ) { return (int) std::llround( v * 1e6 ); }

std::string enc( const std::string& s )
{
    std::ostringstream o;

    for( unsigned char c : s )
    {
        if( isalnum( c ) || c == '-' || c == '_' || c == '.' || c == '~' )
            o << c;
        else
            o << '%' << "0123456789ABCDEF"[c >> 4] << "0123456789ABCDEF"[c & 15];
    }

    return o.str();
}

} // namespace


DIALOG_LAYOUT_REUSE::DIALOG_LAYOUT_REUSE( PCB_EDIT_FRAME* aFrame, const wxString& aAnchor, const wxString& aProjectId,
                                          const wxString& aDocId ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Reuse Past Layout" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame ),
        m_projectId( aProjectId ),
        m_docId( aDocId )
{
    wxBoxSizer* top = new wxBoxSizer( wxVERTICAL );

    // ---- the chip: footprints with more pads than a cluster part has
    wxFlexGridSizer* form = new wxFlexGridSizer( 2, 5, 8 );
    form->AddGrowableCol( 1 );
    form->Add( new wxStaticText( this, wxID_ANY, _( "Chip:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_anchor = new wxChoice( this, wxID_ANY );

    std::vector<const FOOTPRINT*> chips;

    for( const FOOTPRINT* fp : m_frame->GetBoard()->Footprints() )
    {
        if( fp->GetPadCount() > 8 || fp->GetReference() == aAnchor )
            chips.push_back( fp );
    }

    std::sort( chips.begin(), chips.end(), []( const FOOTPRINT* a, const FOOTPRINT* b )
               { return StrNumCmp( a->GetReference(), b->GetReference(), CMP_T::IGNORE_CASE ) < 0; } );

    for( const FOOTPRINT* fp : chips )
    {
        m_refs.push_back( u8( fp->GetReference() ) );
        m_anchor->Append( fp->GetReference() + wxS( "  " ) + fp->GetValue() + wxS( "  (" )
                          + fp->GetFPID().GetLibItemName().wx_str() + wxS( ")" ) );

        if( fp->GetReference() == aAnchor )
            m_anchor->SetSelection( (int) m_refs.size() - 1 );
    }

    if( m_anchor->GetSelection() < 0 && !m_refs.empty() )
        m_anchor->SetSelection( 0 );

    form->Add( m_anchor, 1, wxEXPAND );

    form->Add( new wxStaticText( this, wxID_ANY, _( "Look in:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    wxBoxSizer* where = new wxBoxSizer( wxHORIZONTAL );
    m_online = new wxCheckBox( this, wxID_ANY, _( "My online projects" ) );
    m_online->SetValue( true );
    m_self = new wxCheckBox( this, wxID_ANY, _( "This board" ) );
    m_self->SetValue( true );
    m_files = new wxButton( this, wxID_ANY, _( "Add Board Files..." ) );
    where->Add( m_online, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 12 );
    where->Add( m_self, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 12 );
    where->Add( m_files, 0, wxALIGN_CENTER_VERTICAL );
    form->Add( where, 1, wxEXPAND );

    form->Add( new wxStaticText( this, wxID_ANY, _( "Cluster radius:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    wxBoxSizer* opts = new wxBoxSizer( wxHORIZONTAL );
    m_radius = new wxTextCtrl( this, wxID_ANY, wxS( "6" ), wxDefaultPosition, wxSize( 60, -1 ) );
    m_radius->SetToolTip( _( "How far from the chip a part may sit on the old board and still count as placed with it" ) );
    opts->Add( m_radius, 0, wxALIGN_CENTER_VERTICAL );
    opts->Add( new wxStaticText( this, wxID_ANY, _( "mm" ) ), 0, wxALIGN_CENTER_VERTICAL | wxLEFT | wxRIGHT, 4 );
    m_routing = new wxCheckBox( this, wxID_ANY, _( "Bring tracks and vias" ) );
    m_routing->SetValue( true );
    opts->Add( m_routing, 0, wxALIGN_CENTER_VERTICAL | wxLEFT, 12 );
    opts->AddStretchSpacer();
    m_search = new wxButton( this, wxID_ANY, _( "Search" ) );
    opts->Add( m_search, 0, wxALIGN_CENTER_VERTICAL );
    form->Add( opts, 1, wxEXPAND );
    top->Add( form, 0, wxEXPAND | wxALL, 10 );

    // ---- the candidates and the one picked, as it would land here
    wxBoxSizer* mid = new wxBoxSizer( wxHORIZONTAL );
    m_list = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( 420, 260 ), wxLC_REPORT | wxLC_SINGLE_SEL );
    m_list->AppendColumn( _( "Board" ), wxLIST_FORMAT_LEFT, 150 );
    m_list->AppendColumn( _( "Chip" ), wxLIST_FORMAT_LEFT, 55 );
    m_list->AppendColumn( _( "Parts" ), wxLIST_FORMAT_RIGHT, 60 );
    m_list->AppendColumn( _( "Tracks" ), wxLIST_FORMAT_RIGHT, 55 );
    m_list->AppendColumn( _( "Vias" ), wxLIST_FORMAT_RIGHT, 45 );
    m_list->AppendColumn( _( "Match" ), wxLIST_FORMAT_RIGHT, 50 );
    mid->Add( m_list, 1, wxEXPAND | wxRIGHT, 8 );

    m_preview = new wxPanel( this, wxID_ANY, wxDefaultPosition, wxSize( 300, 260 ) );
    m_preview->SetBackgroundStyle( wxBG_STYLE_PAINT );
    mid->Add( m_preview, 1, wxEXPAND );
    top->Add( mid, 1, wxEXPAND | wxLEFT | wxRIGHT, 10 );

    m_details = new wxStaticText( this, wxID_ANY, _( "Pick the chip and press Search." ) );
    top->Add( m_details, 0, wxEXPAND | wxALL, 10 );

    wxBoxSizer* buttons = new wxBoxSizer( wxHORIZONTAL );
    buttons->AddStretchSpacer();
    m_apply = new wxButton( this, wxID_ANY, _( "Apply Layout" ) );
    m_apply->Enable( false );
    buttons->Add( m_apply, 0, wxRIGHT, 8 );
    buttons->Add( new wxButton( this, wxID_CANCEL, _( "Close" ) ), 0 );
    top->Add( buttons, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10 );

    SetSizer( top );
    top->SetSizeHints( this );
    SetSize( FromDIP( wxSize( 820, 560 ) ) );

    if( COLLAB_AUTH::StoredToken( COLLAB_SESSION::ServerUrl() ).IsEmpty() )
    {
        m_online->SetValue( false );
        m_online->Enable( false );
        m_online->SetToolTip( _( "Sign in to Junction to look in your online projects" ) );
    }

    m_search->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { search(); } );
    m_files->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { addFiles(); } );
    m_apply->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { apply(); } );
    m_list->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& e )
                  {
                      m_pick = (int) e.GetIndex();
                      showCandidate();
                  } );
    m_preview->Bind( wxEVT_PAINT, [this]( wxPaintEvent& ) { paintPreview(); } );
    m_routing->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { if( m_answer.is_object() ) search(); } );

    Centre();
}


std::string DIALOG_LAYOUT_REUSE::anchorRef() const
{
    int i = m_anchor->GetSelection();
    return i >= 0 && i < (int) m_refs.size() ? m_refs[i] : std::string();
}


void DIALOG_LAYOUT_REUSE::addFiles()
{
    wxFileDialog dlg( this, _( "Boards to Look In" ), wxEmptyString, wxEmptyString,
                      _( "KiCad boards (*.kicad_pcb)|*.kicad_pcb" ), wxFD_OPEN | wxFD_FILE_MUST_EXIST | wxFD_MULTIPLE );

    if( dlg.ShowModal() != wxID_OK )
        return;

    wxArrayString paths;
    dlg.GetPaths( paths );

    for( const wxString& p : paths )
    {
        std::ifstream     in( p.fn_str(), std::ios::binary );
        std::stringstream ss;
        ss << in.rdbuf();
        m_sources.push_back( { { "name", u8( wxFileName( p ).GetFullName() ) }, { "id", u8( p ) }, { "pcb", ss.str() } } );
    }

    m_files->SetLabel( wxString::Format( _( "Board Files (%d)..." ), (int) m_sources.size() ) );
    Layout();
}


void DIALOG_LAYOUT_REUSE::search()
{
    std::string ref = anchorRef();
    BOARD*      board = m_frame->GetBoard();
    FOOTPRINT*  chip = nullptr;

    for( FOOTPRINT* fp : board->Footprints() )
    {
        if( u8( fp->GetReference() ) == ref )
            chip = fp;
    }

    if( !chip )
        return;

    double radius = 6;
    m_radius->GetValue().ToDouble( &radius );

    json req = { { "kind", "layout_reuse" }, { "anchor", ref }, { "radius", radius }, { "routing", m_routing->GetValue() },
                 { "self", m_self->GetValue() }, { "max", 20 } };
    json sources = m_sources;
    wxString note;

    {
        wxBusyCursor busy;

        if( m_online->GetValue() )
        {
            wxString server = COLLAB_SESSION::ServerUrl();
            wxString token = COLLAB_AUTH::StoredToken( server );
            std::string path = "/api/layout-reuse/search?text=1&limit=12&footprint="
                               + enc( u8( chip->GetFPID().GetLibItemName().wx_str() ) ) + "&value=" + enc( u8( chip->GetValue() ) );

            if( !m_docId.IsEmpty() )
                path += "&exclude=" + u8( m_docId );

            COLLAB_REST::ERROR_INFO err;
            std::optional<json>     r = COLLAB_REST::CallJson( server, token, wxS( "GET" ), w( path ), nullptr, &err );

            if( r && r->contains( "sources" ) )
            {
                for( const json& s : ( *r )["sources"] )
                {
                    if( !s.contains( "text" ) )
                        continue;

                    sources.push_back( { { "id", s.value( "doc_id", std::string() ) },
                                         { "name", s.value( "project_name", std::string() ) + " / " + s.value( "path", std::string() ) },
                                         { "pcb", s["text"] }, { "refs", s.value( "refs", json::array() ) } } );
                }
            }
            else
            {
                note = COLLAB_REST::DescribeError( err );
            }
        }

        req["sources"] = sources;
        m_answer = ANALYSIS::RunAnalysisJson( board, req );
    }

    m_list->DeleteAllItems();
    m_pick = -1;
    m_apply->Enable( false );

    if( m_answer.contains( "error" ) )
    {
        m_details->SetLabel( w( m_answer["error"].get<std::string>() ) );
        m_preview->Refresh();
        return;
    }

    const json& cands = m_answer["candidates"];

    for( size_t i = 0; i < cands.size(); i++ )
    {
        const json& c = cands[i];
        long        row = m_list->InsertItem( (long) i, w( c["source"].value( "name", std::string() ) ) );
        m_list->SetItem( row, 1, w( c.value( "ref", std::string() ) ) );
        m_list->SetItem( row, 2, wxString::Format( wxS( "%d / %d" ), c.value( "matched", 0 ), c.value( "members", 0 ) ) );
        m_list->SetItem( row, 3, wxString::Format( wxS( "%d" ), c.value( "tracks", 0 ) ) );
        m_list->SetItem( row, 4, wxString::Format( wxS( "%d" ), c.value( "vias", 0 ) ) );
        m_list->SetItem( row, 5, wxString::Format( wxS( "%d%%" ), (int) c.value( "score", 0.0 ) ) );
    }

    if( cands.empty() )
    {
        wxString why = _( "No other layout of this chip was found." );

        for( const json& s : m_answer.value( "skipped", json::array() ) )
            why << wxS( "\n" ) << w( s.value( "source", std::string() ) ) << wxS( ": " ) << w( s.value( "why", std::string() ) );

        if( !note.IsEmpty() )
            why << wxS( "\n" ) << note;

        m_details->SetLabel( why );
    }
    else
    {
        m_list->SetItemState( 0, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );
        m_pick = 0;
        showCandidate();
    }

    m_preview->Refresh();
    Layout();
}


void DIALOG_LAYOUT_REUSE::showCandidate()
{
    if( m_pick < 0 || !m_answer.contains( "candidates" ) || m_pick >= (int) m_answer["candidates"].size() )
        return;

    const json& c = m_answer["candidates"][m_pick];
    const json& p = c["plan"];
    wxString    t;

    t << wxString::Format( _( "%d of %d parts matched; %d to move, %d tracks and %d vias to add." ), c.value( "matched", 0 ),
                           c.value( "members", 0 ), (int) p["moves"].size(), (int) p["tracks"].size(), (int) p["vias"].size() );

    for( const json& u : p["unmatched"] )
        t << wxS( "\n" ) << wxString::Format( _( "No part for %s (%s): %s" ), w( u.value( "ref", std::string() ) ),
                                               w( u.value( "value", std::string() ) ), w( u.value( "why", std::string() ) ) );

    if( !p["left"].empty() )
    {
        wxString refs;

        for( const json& r : p["left"] )
            refs << ( refs.IsEmpty() ? wxS( "" ) : wxS( ", " ) ) << w( r.get<std::string>() );

        t << wxS( "\n" ) << wxString::Format( _( "Wired to the chip here but not in that layout: %s" ), refs );
    }

    for( const json& o : p["overlaps"] )
        t << wxS( "\n" ) << wxString::Format( _( "%s would land on %s" ), w( o.value( "ref", std::string() ) ), w( o.value( "with", std::string() ) ) );

    if( !p["conflicts"].empty() )
        t << wxS( "\n" ) << wxString::Format( _( "%d new pieces of copper come too close to other nets; run DRC after." ), (int) p["conflicts"].size() );

    for( const json& n : p["notes"] )
        t << wxS( "\n" ) << w( n.get<std::string>() );

    m_details->SetLabel( t );
    m_details->Wrap( GetClientSize().x - 20 );
    m_apply->Enable( !p["moves"].empty() || !p["tracks"].empty() || !p["vias"].empty() );
    m_preview->Refresh();
    Layout();
}


void DIALOG_LAYOUT_REUSE::paintPreview()
{
    wxAutoBufferedPaintDC dc( m_preview );
    wxColour              bg = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW );
    dc.SetBackground( wxBrush( bg ) );
    dc.Clear();

    if( m_pick < 0 || !m_answer.contains( "candidates" ) || m_pick >= (int) m_answer["candidates"].size() )
        return;

    const json& plan = m_answer["candidates"][m_pick]["plan"];
    BOARD*      board = m_frame->GetBoard();
    FOOTPRINT*  chip = nullptr;

    for( FOOTPRINT* fp : board->Footprints() )
    {
        if( u8( fp->GetReference() ) == anchorRef() )
            chip = fp;
    }

    if( !chip )
        return;

    // the area: the chip and everything the plan puts round it
    BOX2I box = chip->GetBoundingBox( false );

    for( const json& m : plan["moves"] )
        box.Merge( VECTOR2I( nm( m["x"].get<double>() ), nm( m["y"].get<double>() ) ) );

    for( const json& t : plan["tracks"] )
    {
        box.Merge( VECTOR2I( nm( t["start"][0].get<double>() ), nm( t["start"][1].get<double>() ) ) );
        box.Merge( VECTOR2I( nm( t["end"][0].get<double>() ), nm( t["end"][1].get<double>() ) ) );
    }

    box.Inflate( nm( 2 ) );
    wxSize sz = m_preview->GetClientSize();
    double s = std::min( ( sz.x - 10 ) / (double) box.GetWidth(), ( sz.y - 10 ) / (double) box.GetHeight() );
    auto   at = [&]( double x, double y )
    {
        return wxPoint( (int) ( 5 + ( nm( x ) - box.GetX() ) * s ), (int) ( 5 + ( nm( y ) - box.GetY() ) * s ) );
    };
    auto   atI = [&]( const VECTOR2I& v ) { return at( v.x / 1e6, v.y / 1e6 ); };

    wxColour ink = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT );
    dc.SetPen( wxPen( ink, 1 ) );
    dc.SetBrush( *wxTRANSPARENT_BRUSH );
    BOX2I cb = chip->GetBoundingBox( false );
    wxPoint a = atI( cb.GetOrigin() ), b = atI( cb.GetEnd() );
    dc.DrawRectangle( wxRect( a, b ) );

    for( const PAD* pad : chip->Pads() )
    {
        wxPoint p = atI( pad->GetPosition() );
        dc.DrawCircle( p, std::max( 1, (int) ( 0.15e6 * s ) ) );
    }

    for( const json& t : plan["tracks"] )
    {
        std::string layer = t.value( "layer", std::string() );
        wxColour    c = layer == "F.Cu" ? wxColour( 200, 52, 52 ) : layer == "B.Cu" ? wxColour( 77, 127, 196 ) : wxColour( 194, 194, 0 );
        dc.SetPen( wxPen( c, std::max( 1, (int) ( t["width"].get<double>() * 1e6 * s ) ) ) );
        dc.DrawLine( at( t["start"][0].get<double>(), t["start"][1].get<double>() ), at( t["end"][0].get<double>(), t["end"][1].get<double>() ) );
    }

    dc.SetPen( wxPen( ink, 1 ) );
    dc.SetBrush( wxBrush( wxColour( 180, 180, 180 ) ) );

    for( const json& v : plan["vias"] )
        dc.DrawCircle( at( v["at"][0].get<double>(), v["at"][1].get<double>() ), std::max( 2, (int) ( v["size"].get<double>() / 2 * 1e6 * s ) ) );

    dc.SetBrush( *wxTRANSPARENT_BRUSH );
    dc.SetPen( wxPen( wxColour( 0, 150, 120 ), 1 ) );
    dc.SetTextForeground( ink );
    dc.SetFont( wxFont( 7, wxFONTFAMILY_SWISS, wxFONTSTYLE_NORMAL, wxFONTWEIGHT_NORMAL ) );

    for( const json& m : plan["moves"] )
    {
        FOOTPRINT* fp = nullptr;

        for( FOOTPRINT* f : board->Footprints() )
        {
            if( u8( f->GetReference() ) == m.value( "ref", std::string() ) )
                fp = f;
        }

        if( !fp )
            continue;

        // the part's body at its new turn
        BOX2I  pb = fp->GetBoundingBox( false );
        double turn = m["rotation"].get<double>() - fp->GetOrientation().Normalized().AsDegrees();
        bool   across = std::fmod( std::abs( turn ) + 45.0, 180.0 ) > 90.0;
        double hw = ( across ? pb.GetHeight() : pb.GetWidth() ) / 2e6, hh = ( across ? pb.GetWidth() : pb.GetHeight() ) / 2e6;
        double x = m["x"].get<double>(), y = m["y"].get<double>();
        dc.DrawRectangle( wxRect( at( x - hw, y - hh ), at( x + hw, y + hh ) ) );
        dc.DrawText( w( m.value( "ref", std::string() ) ), at( x - hw, y + hh ) );
    }
}


void DIALOG_LAYOUT_REUSE::apply()
{
    if( m_pick < 0 )
        return;

    const json&  plan = m_answer["candidates"][m_pick]["plan"];
    BOARD*       board = m_frame->GetBoard();
    BOARD_COMMIT commit( m_frame );
    int          changed = 0;

    for( const json& m : plan["moves"] )
    {
        for( FOOTPRINT* fp : board->Footprints() )
        {
            if( u8( fp->GetReference() ) != m.value( "ref", std::string() ) || fp->IsLocked() )
                continue;

            commit.Modify( fp );

            if( fp->IsFlipped() != ( m.value( "side", std::string() ) == "back" ) )
                fp->Flip( fp->GetPosition(), FLIP_DIRECTION::LEFT_RIGHT );

            fp->SetOrientationDegrees( m["rotation"].get<double>() );
            fp->SetPosition( VECTOR2I( nm( m["x"].get<double>() ), nm( m["y"].get<double>() ) ) );
            changed++;
            break;
        }
    }

    auto layerOf = [&]( const std::string& aName ) -> PCB_LAYER_ID
    {
        int l = board->GetLayerID( w( aName ) );
        return l >= 0 ? ToLAYER_ID( l ) : UNDEFINED_LAYER;
    };

    for( const json& t : plan["tracks"] )
    {
        PCB_LAYER_ID  layer = layerOf( t.value( "layer", std::string() ) );
        NETINFO_ITEM* net = board->FindNet( w( t.value( "net", std::string() ) ) );

        if( layer == UNDEFINED_LAYER )
            continue;

        VECTOR2I a( nm( t["start"][0].get<double>() ), nm( t["start"][1].get<double>() ) );
        VECTOR2I b( nm( t["end"][0].get<double>() ), nm( t["end"][1].get<double>() ) );
        PCB_TRACK* track;

        if( t.contains( "mid" ) )
        {
            PCB_ARC* arc = new PCB_ARC( board );
            arc->SetMid( VECTOR2I( nm( t["mid"][0].get<double>() ), nm( t["mid"][1].get<double>() ) ) );
            track = arc;
        }
        else
        {
            track = new PCB_TRACK( board );
        }

        track->SetStart( a );
        track->SetEnd( b );
        track->SetWidth( nm( t["width"].get<double>() ) );
        track->SetLayer( layer );

        if( net )
            track->SetNet( net );

        commit.Add( track );
        changed++;
    }

    for( const json& v : plan["vias"] )
    {
        PCB_LAYER_ID top = layerOf( v["layers"][0].get<std::string>() ), bottom = layerOf( v["layers"][1].get<std::string>() );

        if( top == UNDEFINED_LAYER || bottom == UNDEFINED_LAYER )
            continue;

        PCB_VIA* via = new PCB_VIA( board );
        via->SetPosition( VECTOR2I( nm( v["at"][0].get<double>() ), nm( v["at"][1].get<double>() ) ) );
        std::string type = v.value( "via_type", std::string( "through" ) );
        via->SetViaType( top == F_Cu && bottom == B_Cu ? VIATYPE::THROUGH
                         : type == "micro"            ? VIATYPE::MICROVIA
                         : type == "buried"           ? VIATYPE::BURIED
                                                      : VIATYPE::BLIND );
        via->SetLayerPair( top, bottom );
        via->SetWidth( PADSTACK::ALL_LAYERS, nm( v["size"].get<double>() ) );
        via->SetDrill( nm( v["drill"].get<double>() ) );

        if( NETINFO_ITEM* net = board->FindNet( w( v.value( "net", std::string() ) ) ) )
            via->SetNet( net );

        commit.Add( via );
        changed++;
    }

    if( !changed )
        return;

    const json& c = m_answer["candidates"][m_pick];
    commit.Push( wxString::Format( _( "Reuse Layout of %s from %s" ), w( anchorRef() ),
                                   w( c["source"].value( "name", std::string() ) ) ) );
    m_frame->GetCanvas()->Refresh();
    EndModal( wxID_OK );
}
