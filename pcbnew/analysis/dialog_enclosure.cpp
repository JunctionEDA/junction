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

#include "dialog_enclosure.h"
#include "enclosure_occ.h"

#include <algorithm>
#include <cmath>

#include <board.h>
#include <pcb_edit_frame.h>
#include <wx/busyinfo.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/checklst.h>
#include <wx/choice.h>
#include <wx/config.h>
#include <wx/dcbuffer.h>
#include <wx/filedlg.h>
#include <wx/filename.h>
#include <wx/msgdlg.h>
#include <wx/panel.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>

using namespace ANALYSIS;

namespace
{

const wxString OPTIONS_KEY = wxS( "Junction/EnclosureOptions" );
const char*    SCREWS[] = { "auto", "M2", "M2.5", "M3", "M4" };

wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}

wxString mm( double v )
{
    wxString s = wxString::FromCDouble( std::round( v * 100 ) / 100, 2 );

    while( s.Contains( wxS( "." ) ) && ( s.EndsWith( wxS( "0" ) ) || s.EndsWith( wxS( "." ) ) ) )
        s.RemoveLast();

    return s;
}

double numberOf( wxTextCtrl* aCtrl, double aDefault )
{
    wxString t = aCtrl->GetValue();
    t.Replace( wxS( "," ), wxS( "." ) );
    double v = 0;
    return t.Strip( wxString::both ).ToCDouble( &v ) && v >= 0 ? v : aDefault;
}

/// Board millimetres to the panel, keeping the aspect: the plan's outside box fills the panel with a margin.
struct VIEW
{
    double s = 1, ox = 0, oy = 0;

    wxPoint at( double x, double y ) const { return wxPoint( (int) std::lround( ox + x * s ), (int) std::lround( oy + y * s ) ); }
};

VIEW fit( const wxSize& aSize, double x0, double y0, double x1, double y1, int aMargin )
{
    VIEW   v;
    double w = std::max( x1 - x0, 1e-3 ), h = std::max( y1 - y0, 1e-3 );
    v.s = std::min( ( aSize.x - 2 * aMargin ) / w, ( aSize.y - 2 * aMargin ) / h );
    v.ox = ( aSize.x - w * v.s ) / 2 - x0 * v.s;
    v.oy = ( aSize.y - h * v.s ) / 2 - y0 * v.s;
    return v;
}

void drawPolys( wxDC& dc, const VIEW& v, const std::vector<std::vector<EPT>>& polys )
{
    for( const std::vector<EPT>& p : polys )
    {
        std::vector<wxPoint> pts;

        for( const EPT& q : p )
            pts.push_back( v.at( q[0], q[1] ) );

        if( pts.size() >= 3 )
            dc.DrawPolygon( (int) pts.size(), pts.data() );
    }
}

} // namespace


DIALOG_ENCLOSURE::DIALOG_ENCLOSURE( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Enclosure from Board" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    ENCLOSURE_OPTIONS O;
    wxString          saved;

    if( wxConfigBase::Get() && wxConfigBase::Get()->Read( OPTIONS_KEY, &saved ) )
    {
        nlohmann::json j = nlohmann::json::parse( saved.ToStdString(), nullptr, false );

        if( j.is_object() )
            O = EnclosureOptions( j );
    }

    wxBoxSizer*   outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* intro = new wxStaticText( this, wxID_ANY,
            _( "A base and a lid fitted to the board outline: a standoff under every mounting hole, a post over it "
               "in the lid (one screw holds lid, board and base), and an opening in the wall in front of every "
               "connector at the board edge. Heights come from the parts' 3D bodies. The files line up with the "
               "board's own STEP export." ) );
    intro->Wrap( FromDIP( 900 ) );
    outer->Add( intro, 0, wxEXPAND | wxALL, 8 );

    wxBoxSizer*      cols = new wxBoxSizer( wxHORIZONTAL );
    wxBoxSizer*      left = new wxBoxSizer( wxVERTICAL );
    wxFlexGridSizer* form = new wxFlexGridSizer( 3, 4, 8 );

    auto field = [&]( const wxString& aLabel, double aValue ) -> wxTextCtrl*
    {
        form->Add( new wxStaticText( this, wxID_ANY, aLabel ), 0, wxALIGN_CENTER_VERTICAL );
        wxTextCtrl* t = new wxTextCtrl( this, wxID_ANY, mm( aValue ), wxDefaultPosition, wxSize( FromDIP( 70 ), -1 ),
                                        wxTE_PROCESS_ENTER );
        form->Add( t, 0, wxEXPAND );
        form->Add( new wxStaticText( this, wxID_ANY, _( "mm" ) ), 0, wxALIGN_CENTER_VERTICAL );
        t->Bind( wxEVT_TEXT_ENTER, [this]( wxCommandEvent& ) { refresh(); } );
        t->Bind( wxEVT_KILL_FOCUS, [this]( wxFocusEvent& e ) { refresh(); e.Skip(); } );
        return t;
    };

    m_wall = field( _( "Wall:" ), O.wall );
    m_floor = field( _( "Floor and top:" ), O.floor );
    m_gap = field( _( "Gap to the board:" ), O.gap );
    m_above = field( _( "Room above parts:" ), O.topClearance );
    m_below = field( _( "Room below parts:" ), O.bottomClearance );
    m_standoff = field( _( "Lowest standoff:" ), O.minStandoff );

    form->Add( new wxStaticText( this, wxID_ANY, _( "Screws:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_screw = new wxChoice( this, wxID_ANY );
    m_screw->Append( _( "To fit the holes" ) );

    for( size_t i = 1; i < std::size( SCREWS ); i++ )
        m_screw->Append( SCREWS[i] );

    m_screw->SetSelection( 0 );

    for( size_t i = 1; i < std::size( SCREWS ); i++ )
    {
        if( O.screw == SCREWS[i] )
            m_screw->SetSelection( (int) i );
    }

    form->Add( m_screw, 0, wxEXPAND );
    form->AddSpacer( 0 );
    left->Add( form, 0, wxBOTTOM, 8 );

    m_lip = new wxCheckBox( this, wxID_ANY, _( "Locating lip" ) );
    m_lip->SetValue( O.lip );
    wxFlexGridSizer* lipRow = new wxFlexGridSizer( 3, 4, 8 );
    form = lipRow;
    m_lipHeight = field( _( "Lip height:" ), O.lipHeight );
    left->Add( m_lip, 0, wxBOTTOM, 4 );
    left->Add( lipRow, 0, wxLEFT | wxBOTTOM, 4 );

    m_lidScrews = new wxCheckBox( this, wxID_ANY, _( "Screw the lid through the board" ) );
    m_lidScrews->SetValue( O.lidScrews );
    left->Add( m_lidScrews, 0, wxBOTTOM, 4 );
    m_vents = new wxCheckBox( this, wxID_ANY, _( "Vent slots in the lid" ) );
    m_vents->SetValue( O.vents );
    left->Add( m_vents, 0, wxBOTTOM, 4 );

    m_openings = new wxCheckBox( this, wxID_ANY, _( "Openings for the parts at the edge" ) );
    m_openings->SetValue( O.openings );
    left->Add( m_openings, 0, wxBOTTOM, 4 );
    wxFlexGridSizer* openRow = new wxFlexGridSizer( 3, 4, 8 );
    form = openRow;
    m_openingClearance = field( _( "Around each part:" ), O.openingClearance );
    left->Add( openRow, 0, wxLEFT | wxBOTTOM, 4 );

    m_openingList = new wxCheckListBox( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 260 ), FromDIP( 140 ) ) );
    left->Add( m_openingList, 1, wxEXPAND | wxBOTTOM, 8 );

    wxBoxSizer* btns = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   stepBtn = new wxButton( this, wxID_ANY, _( "Export STEP..." ) );
    wxButton*   stlBtn = new wxButton( this, wxID_ANY, _( "Export STL..." ) );
    btns->Add( stepBtn, 0, wxRIGHT, 4 );
    btns->Add( stlBtn, 0 );
    left->Add( btns, 0 );
    cols->Add( left, 0, wxEXPAND | wxRIGHT, 12 );

    wxBoxSizer* right = new wxBoxSizer( wxVERTICAL );
    m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
    right->Add( m_summary, 0, wxEXPAND | wxBOTTOM, 6 );
    m_top = new wxPanel( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 560 ), FromDIP( 330 ) ) );
    m_top->SetBackgroundStyle( wxBG_STYLE_PAINT );
    right->Add( m_top, 3, wxEXPAND | wxBOTTOM, 6 );
    m_side = new wxPanel( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 560 ), FromDIP( 120 ) ) );
    m_side->SetBackgroundStyle( wxBG_STYLE_PAINT );
    right->Add( m_side, 1, wxEXPAND );
    cols->Add( right, 1, wxEXPAND );
    outer->Add( cols, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    wxStdDialogButtonSizer* std = new wxStdDialogButtonSizer();
    std->AddButton( new wxButton( this, wxID_CANCEL, _( "Close" ) ) );
    std->Realize();
    outer->Add( std, 0, wxEXPAND | wxALL, 8 );

    SetSizerAndFit( outer );
    Centre();

    for( wxCheckBox* c : { m_lip, m_lidScrews, m_vents, m_openings } )
        c->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { refresh(); } );

    m_screw->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { refresh(); } );
    m_openingList->Bind( wxEVT_CHECKLISTBOX,
                         [this]( wxCommandEvent& e )
                         {
                             int i = e.GetInt();

                             if( i < 0 || i >= (int) m_openingRefs.size() )
                                 return;

                             if( m_openingList->IsChecked( i ) )
                                 m_skip.erase( m_openingRefs[i] );
                             else
                                 m_skip.insert( m_openingRefs[i] );

                             refresh();
                         } );
    m_top->Bind( wxEVT_PAINT, [this]( wxPaintEvent& ) { paintTop( m_top ); } );
    m_side->Bind( wxEVT_PAINT, [this]( wxPaintEvent& ) { paintSide( m_side ); } );
    m_top->Bind( wxEVT_SIZE, [this]( wxSizeEvent& e ) { m_top->Refresh(); e.Skip(); } );
    m_side->Bind( wxEVT_SIZE, [this]( wxSizeEvent& e ) { m_side->Refresh(); e.Skip(); } );
    stepBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { exportStep(); } );
    stlBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { exportStl(); } );

    for( const std::string& s : O.skip )
        m_skip.insert( s );

    refresh();
}


DIALOG_ENCLOSURE::~DIALOG_ENCLOSURE()
{
    if( wxConfigBase::Get() )
    {
        nlohmann::json j = EnclosurePlanJson( m_plan, false );

        if( j.contains( "options" ) )
            wxConfigBase::Get()->Write( OPTIONS_KEY, u8( j["options"].dump() ) );
    }
}


ENCLOSURE_OPTIONS DIALOG_ENCLOSURE::options() const
{
    ENCLOSURE_OPTIONS o;
    o.wall = std::max( 0.4, numberOf( m_wall, o.wall ) );
    o.floor = std::max( 0.4, numberOf( m_floor, o.floor ) );
    o.gap = numberOf( m_gap, o.gap );
    o.topClearance = numberOf( m_above, o.topClearance );
    o.bottomClearance = numberOf( m_below, o.bottomClearance );
    o.minStandoff = std::max( 0.5, numberOf( m_standoff, o.minStandoff ) );
    o.screw = SCREWS[std::clamp( m_screw->GetSelection(), 0, (int) std::size( SCREWS ) - 1 )];
    o.lip = m_lip->GetValue();
    o.lipHeight = std::max( 0.2, numberOf( m_lipHeight, o.lipHeight ) );
    o.lidScrews = m_lidScrews->GetValue();
    o.vents = m_vents->GetValue();
    o.openings = m_openings->GetValue();
    o.openingClearance = numberOf( m_openingClearance, o.openingClearance );
    o.skip = m_skip;
    return o;
}


void DIALOG_ENCLOSURE::refresh()
{
    ENCLOSURE_OPTIONS o = options();
    m_lipHeight->Enable( o.lip );
    m_openingClearance->Enable( o.openings );
    m_openingList->Enable( o.openings );

    // the list shows every candidate: plan once without skipping anything to find them
    ENCLOSURE_OPTIONS all = o;
    all.skip.clear();
    ENCLOSURE_PLAN candidates = PlanEnclosure( m_frame->GetBoard(), all );
    m_plan = PlanEnclosure( m_frame->GetBoard(), o );

    m_openingList->Clear();
    m_openingRefs.clear();

    for( const ENCLOSURE_OPENING& op : candidates.openings )
    {
        wxString label = wxString::Format( wxS( "%s  %s, %s x %s mm" ), u8( op.ref ), u8( op.side ), mm( op.width ),
                                           mm( op.z1 - op.z0 ) );
        int i = m_openingList->Append( label );
        m_openingList->Check( i, !m_skip.count( op.ref ) );
        m_openingRefs.push_back( op.ref );
    }

    if( !m_plan.ok )
    {
        m_summary->SetLabel( u8( m_plan.error ) );
    }
    else
    {
        wxString s = wxString::Format(
                _( "Outside %s x %s x %s mm. Standoffs %s mm high under %d holes. Room above the board %s mm "
                   "(tallest %s)." ),
                mm( m_plan.maxX - m_plan.minX ), mm( m_plan.maxY - m_plan.minY ), mm( m_plan.top - m_plan.bottom ),
                mm( -m_plan.floorTop ), (int) m_plan.holes.size(), mm( m_plan.ceiling - m_plan.boardTop ),
                m_plan.tallestTopRef.empty() ? wxString( _( "none" ) ) : u8( m_plan.tallestTopRef ) );

        if( !m_plan.screwSize.empty() )
            s += wxS( " " )
                 + wxString::Format( _( "Screws: %d x %s x %s mm." ), (int) m_plan.holes.size(),
                                     u8( m_plan.screwSize ),
                                     m_plan.screwLength > 0 ? mm( m_plan.screwLength ) : wxString( wxS( "?" ) ) );

        if( m_plan.vents )
            s += wxS( " " ) + wxString::Format( _( "%d vent slots." ), m_plan.vents );

        for( const std::string& w : m_plan.warnings )
            s += wxS( "\n" ) + u8( w );

        m_summary->SetLabel( s );
        m_summary->Wrap( m_top->GetSize().x > 0 ? m_top->GetSize().x : FromDIP( 560 ) );
    }

    Layout();
    m_top->Refresh();
    m_side->Refresh();
}


void DIALOG_ENCLOSURE::paintTop( wxPanel* aPanel )
{
    wxAutoBufferedPaintDC dc( aPanel );
    wxColour              bg = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW );
    bool                  dark = bg.GetLuminance() < 0.5;
    dc.SetBackground( wxBrush( bg ) );
    dc.Clear();

    if( !m_plan.ok )
        return;

    VIEW v = fit( aPanel->GetClientSize(), m_plan.minX, m_plan.minY, m_plan.maxX, m_plan.maxY, FromDIP( 26 ) );
    wxColour shell = dark ? wxColour( 110, 116, 126 ) : wxColour( 160, 166, 176 );
    wxColour cavity = dark ? wxColour( 40, 42, 46 ) : wxColour( 236, 238, 241 );

    dc.SetPen( wxPen( shell.ChangeLightness( 70 ), 1 ) );
    dc.SetBrush( wxBrush( shell ) );
    drawPolys( dc, v, m_plan.outer );
    dc.SetBrush( wxBrush( cavity ) );
    drawPolys( dc, v, m_plan.inner );
    dc.SetPen( wxPen( wxColour( 30, 120, 70 ), 1 ) );
    dc.SetBrush( wxBrush( wxColour( 40, 150, 90, 90 ) ) );
    drawPolys( dc, v, m_plan.board );

    // vents (drawn from the lid's recipe)
    for( const ENCLOSURE_BODY& b : m_plan.bodies )
    {
        for( const ENCLOSURE_OP& op : b.ops )
        {
            if( op.role == "vent" )
            {
                dc.SetPen( wxPen( shell.ChangeLightness( 60 ), 1 ) );
                dc.SetBrush( *wxTRANSPARENT_BRUSH );
                drawPolys( dc, v, { op.shape.pts } );
            }
        }
    }

    for( const ENCLOSURE_HOLE& h : m_plan.holes )
    {
        wxPoint c = v.at( h.x, h.y );
        dc.SetPen( wxPen( wxColour( 200, 140, 30 ), 1 ) );
        dc.SetBrush( wxBrush( wxColour( 230, 170, 50 ) ) );
        dc.DrawCircle( c, std::max( 2, (int) std::lround( std::max( h.post, h.standoff ) / 2 * v.s ) ) );
        dc.SetBrush( wxBrush( cavity ) );
        dc.DrawCircle( c, std::max( 1, (int) std::lround( ( h.clear > 0 ? h.clear : h.drill ) / 2 * v.s ) ) );
    }

    for( const ENCLOSURE_OPENING& op : m_plan.openings )
    {
        double  half = op.width / 2, reach = m_plan.options.gap + m_plan.options.wall + 0.6;
        wxPoint pts[4] = { v.at( op.x - op.along[0] * half, op.y - op.along[1] * half ),
                           v.at( op.x + op.along[0] * half, op.y + op.along[1] * half ),
                           v.at( op.x + op.along[0] * half + op.out[0] * reach,
                                 op.y + op.along[1] * half + op.out[1] * reach ),
                           v.at( op.x - op.along[0] * half + op.out[0] * reach,
                                 op.y - op.along[1] * half + op.out[1] * reach ) };
        dc.SetPen( wxPen( wxColour( 200, 50, 50 ), 1 ) );
        dc.SetBrush( wxBrush( wxColour( 220, 70, 70 ) ) );
        dc.DrawPolygon( 4, pts );
        dc.SetTextForeground( dark ? *wxWHITE : *wxBLACK );
        wxPoint t = v.at( op.x + op.out[0] * ( reach + 1.5 ), op.y + op.out[1] * ( reach + 1.5 ) );
        wxSize  ts = dc.GetTextExtent( u8( op.ref ) );
        wxSize  cs = aPanel->GetClientSize();
        int     tx = std::clamp( t.x - ts.x / 2, 2, std::max( 2, cs.x - ts.x - 2 ) );
        int     ty = std::clamp( t.y - ts.y / 2, 2, std::max( 2, cs.y - ts.y - 2 ) );
        dc.DrawText( u8( op.ref ), tx, ty );
    }
}


void DIALOG_ENCLOSURE::paintSide( wxPanel* aPanel )
{
    // a section along the board's width at its middle: walls, floor, top, the board and the split
    wxAutoBufferedPaintDC dc( aPanel );
    wxColour              bg = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW );
    bool                  dark = bg.GetLuminance() < 0.5;
    dc.SetBackground( wxBrush( bg ) );
    dc.Clear();

    if( !m_plan.ok )
        return;

    const ENCLOSURE_PLAN& p = m_plan;
    const double          w = p.options.wall;
    VIEW v = fit( aPanel->GetClientSize(), p.minX, -p.top, p.maxX, -p.bottom, FromDIP( 10 ) );
    auto rect = [&]( double x0, double z0, double x1, double z1 )
    {
        wxPoint a = v.at( x0, -z1 ), b = v.at( x1, -z0 );
        dc.DrawRectangle( a.x, a.y, std::max( 1, b.x - a.x ), std::max( 1, b.y - a.y ) );
    };

    wxColour base = dark ? wxColour( 110, 116, 126 ) : wxColour( 160, 166, 176 );
    wxColour lid = dark ? wxColour( 90, 110, 140 ) : wxColour( 140, 160, 195 );
    dc.SetPen( *wxTRANSPARENT_PEN );
    dc.SetBrush( wxBrush( base ) );
    rect( p.minX, p.bottom, p.maxX, p.floorTop );            // floor
    rect( p.minX, p.bottom, p.minX + w, p.split );           // walls
    rect( p.maxX - w, p.bottom, p.maxX, p.split );
    dc.SetBrush( wxBrush( lid ) );
    rect( p.minX, p.ceiling, p.maxX, p.top );                // top
    rect( p.minX, p.split, p.minX + w, p.top );
    rect( p.maxX - w, p.split, p.maxX, p.top );

    for( const ENCLOSURE_HOLE& h : p.holes )
    {
        dc.SetBrush( wxBrush( base ) );
        rect( h.x - h.standoff / 2, p.floorTop, h.x + h.standoff / 2, 0 );

        if( h.post > 0 )
        {
            dc.SetBrush( wxBrush( lid ) );
            rect( h.x - h.post / 2, p.boardTop, h.x + h.post / 2, p.ceiling );
        }
    }

    double bx0 = 1e9, bx1 = -1e9;

    for( const std::vector<EPT>& poly : p.board )
    {
        for( const EPT& q : poly )
        {
            bx0 = std::min( bx0, q[0] );
            bx1 = std::max( bx1, q[0] );
        }
    }

    dc.SetBrush( wxBrush( wxColour( 40, 150, 90 ) ) );
    rect( bx0, 0, bx1, p.boardTop );
    dc.SetPen( wxPen( wxColour( 220, 70, 70 ), 1, wxPENSTYLE_SHORT_DASH ) );
    wxPoint a = v.at( p.minX, -p.split ), b = v.at( p.maxX, -p.split );
    dc.DrawLine( a, b );
}


void DIALOG_ENCLOSURE::exportStep()
{
    if( !m_plan.ok )
        return;

    wxFileName fn( m_frame->GetBoard()->GetFileName() );
    fn.SetName( fn.GetName() + wxS( "-enclosure" ) );
    fn.SetExt( wxS( "step" ) );
    wxFileDialog dlg( this, _( "Export Enclosure STEP" ), fn.GetPath(), fn.GetFullName(),
                      _( "STEP files" ) + wxS( " (*.step;*.stp)|*.step;*.stp" ), wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    std::string err;
    {
        wxBusyCursor busy;
        err = WriteEnclosureStep( m_plan, std::string( dlg.GetPath().ToUTF8() ) );
    }

    if( !err.empty() )
        wxMessageBox( u8( err ), _( "Enclosure from Board" ), wxOK | wxICON_ERROR, this );
    else
        m_frame->SetStatusText( wxString::Format( _( "Wrote %s" ), dlg.GetPath() ) );
}


void DIALOG_ENCLOSURE::exportStl()
{
    if( !m_plan.ok )
        return;

    wxFileName fn( m_frame->GetBoard()->GetFileName() );
    fn.SetName( fn.GetName() + wxS( "-enclosure" ) );
    fn.SetExt( wxS( "stl" ) );
    wxFileDialog dlg( this, _( "Export Enclosure STL (one file per part, laid out to print)" ), fn.GetPath(),
                      fn.GetFullName(), _( "STL files" ) + wxS( " (*.stl)|*.stl" ),
                      wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    std::vector<std::string> written;
    std::string              err;
    {
        wxBusyCursor busy;
        err = WriteEnclosureStl( m_plan, std::string( dlg.GetPath().ToUTF8() ), true, written );
    }

    if( !err.empty() )
        wxMessageBox( u8( err ), _( "Enclosure from Board" ), wxOK | wxICON_ERROR, this );
    else
        m_frame->SetStatusText( wxString::Format( _( "Wrote %d STL files beside %s" ), (int) written.size(),
                                                  dlg.GetPath() ) );
}
