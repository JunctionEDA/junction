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

#include "dialog_em_simulation.h"

#include <algorithm>
#include <cmath>
#include <set>
#include <thread>

#include <board.h>
#include <netinfo.h>
#include <paths.h>
#include <pcb_edit_frame.h>
#include <tool/tool_manager.h>
#include <widgets/html_window.h>
#include <collab/collab_auth.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
#include "collab/pcb_collab_tool.h"

#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/combobox.h>
#include <wx/dcbuffer.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/filename.h>
#include <wx/gauge.h>
#include <wx/graphics.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/process.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/statbox.h>
#include <wx/stattext.h>
#include <wx/stdpaths.h>
#include <wx/textctrl.h>
#include <wx/utils.h>

#include "em_line.h"
#include "si_common.h"

using namespace ANALYSIS;
using json = nlohmann::json;


/// S11 (and S21) over the sweep, the band shaded and the -10 dB line drawn (em-result.ts emPlotSvg).
class EM_PLOT_PANEL : public wxPanel
{
public:
    EM_PLOT_PANEL( wxWindow* aParent, int aHeight ) :
            wxPanel( aParent, wxID_ANY, wxDefaultPosition, wxSize( -1, aHeight ) )
    {
        SetBackgroundStyle( wxBG_STYLE_PAINT );
        Bind( wxEVT_PAINT, &EM_PLOT_PANEL::onPaint, this );
        Bind( wxEVT_SIZE, [this]( wxSizeEvent& e ) { Refresh(); e.Skip(); } );
    }

    void Clear( const wxString& aMessage )
    {
        m_f.clear();
        m_message = aMessage;
        Refresh();
    }

    void Set( const json& aResult, const std::string& aTitle )
    {
        auto vec = []( const json& j )
        {
            std::vector<double> v;

            if( j.is_array() )
            {
                for( const json& x : j )
                    v.push_back( x.is_number() ? x.get<double>() : NAN );
            }

            return v;
        };

        m_f = vec( aResult["f"] );
        m_s11 = vec( aResult["s11_db"] );
        m_s21 = aResult.contains( "s21_db" ) ? vec( aResult["s21_db"] ) : std::vector<double>();
        m_b0 = aResult["summary"]["band_hz"][0].get<double>();
        m_b1 = aResult["summary"]["band_hz"][1].get<double>();
        m_title = aTitle;
        Refresh();
    }

private:
    void onPaint( wxPaintEvent& )
    {
        wxAutoBufferedPaintDC dc( this );
        wxSize                sz = GetClientSize();
        bool                  dark = wxSystemSettings::GetAppearance().IsDark();
        wxColour              bg = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW );
        wxColour              fg = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT );
        wxColour              grid = dark ? wxColour( 58, 58, 58 ) : wxColour( 221, 221, 221 );

        dc.SetBackground( wxBrush( bg ) );
        dc.Clear();

        std::unique_ptr<wxGraphicsContext> gc( wxGraphicsContext::Create( dc ) );

        if( !gc )
            return;

        wxFont font = GetFont();
        font.SetPointSize( std::max( 7, font.GetPointSize() - 1 ) );

        auto textAt = [&]( const wxString& s, double x, double y, int anchor, const wxColour& c )
        {
            double w, h;
            gc->SetFont( font, c );
            gc->GetTextExtent( s, &w, &h );
            gc->DrawText( s, anchor == 0 ? x : anchor == 1 ? x - w / 2 : x - w, y - h * 0.8 );
        };

        if( m_f.size() < 2 )
        {
            textAt( m_message, sz.x / 2.0, sz.y / 2.0, 1, fg );
            return;
        }

        double W = sz.x, H = sz.y, L = FromDIP( 52 ), R = FromDIP( 16 ), T = FromDIP( 30 ), B = FromDIP( 36 );
        double pw = W - L - R, ph = H - T - B;

        if( pw < 40 || ph < 40 )
            return;

        double f0 = m_f.front(), f1 = m_f.back();
        double lo = -30;

        for( double v : m_s11 )
            lo = std::min( lo, v );

        for( double v : m_s21 )
            lo = std::min( lo, v );

        lo = std::max( -60.0, std::floor( lo / 10 ) * 10 );

        auto X = [&]( double hz ) { return L + ( hz - f0 ) / ( f1 - f0 ) * pw; };
        auto Y = [&]( double db ) { return T + ( std::min( 0.0, std::max( lo, db ) ) / lo ) * ph; };
        auto line = [&]( double x1, double y1, double x2, double y2 )
        {
            wxGraphicsPath p = gc->CreatePath();
            p.MoveToPoint( x1, y1 );
            p.AddLineToPoint( x2, y2 );
            gc->StrokePath( p );
        };

        // the band
        double bx0 = X( std::max( m_b0, f0 ) ), bx1 = X( std::min( m_b1, f1 ) );
        gc->SetPen( *wxTRANSPARENT_PEN );
        gc->SetBrush( wxBrush( dark ? wxColour( 90, 160, 255, 41 ) : wxColour( 40, 110, 220, 26 ) ) );
        gc->DrawRectangle( bx0, T, std::max( 1.0, bx1 - bx0 ), ph );

        gc->SetPen( wxPen( grid, 1 ) );

        for( double db = 0; db >= lo; db -= 10 )
        {
            line( L, Y( db ), L + pw, Y( db ) );
            textAt( wxString::Format( wxS( "%g" ), db ), L - 8, Y( db ) + 4, 2, fg );
        }

        double span = ( f1 - f0 ) / 1e9, step = 10;

        for( double s : { 0.05, 0.1, 0.2, 0.25, 0.5, 1.0, 2.0, 5.0 } )
        {
            if( span / s <= 8 )
            {
                step = s;
                break;
            }
        }

        for( double g = std::ceil( f0 / 1e9 / step ) * step; g <= f1 / 1e9 + 1e-9; g += step )
        {
            gc->SetPen( wxPen( grid, 1 ) );
            line( X( g * 1e9 ), T, X( g * 1e9 ), T + ph );
            textAt( wxString::FromUTF8( Js( JsRound( g * 1000 ) / 1000 ) ), X( g * 1e9 ), T + ph + 18, 1, fg );
        }

        gc->SetPen( wxPen( wxColour( 208, 64, 64 ), 1, wxPENSTYLE_LONG_DASH ) );
        line( L, Y( -10 ), L + pw, Y( -10 ) );

        auto curve = [&]( const std::vector<double>& ys, const wxColour& c )
        {
            wxGraphicsPath p = gc->CreatePath();

            for( size_t i = 0; i < ys.size() && i < m_f.size(); i++ )
            {
                if( i == 0 )
                    p.MoveToPoint( X( m_f[i] ), Y( ys[i] ) );
                else
                    p.AddLineToPoint( X( m_f[i] ), Y( ys[i] ) );
            }

            gc->SetPen( wxPen( c, 2 ) );
            gc->StrokePath( p );
        };

        wxColour blue = dark ? wxColour( 0x6f, 0xb0, 0xff ) : wxColour( 0x1f, 0x5f, 0xc4 );
        wxColour orange = dark ? wxColour( 0xf0, 0xa0, 0x40 ) : wxColour( 0xc0, 0x60, 0x00 );
        curve( m_s11, blue );

        if( !m_s21.empty() )
            curve( m_s21, orange );

        gc->SetPen( wxPen( fg, 1 ) );
        gc->SetBrush( *wxTRANSPARENT_BRUSH );
        gc->DrawRectangle( L, T, pw, ph );

        textAt( wxString::FromUTF8( m_title ), L, T - 10, 0, fg );
        textAt( m_s21.empty() ? _( "S11" ) : _( "S11 (blue), S21 (orange)" ), L + pw, T - 10, 2, fg );
        textAt( _( "Frequency (GHz)" ), L + pw / 2, H - 6, 1, fg );
        textAt( wxS( "dB" ), FromDIP( 14 ), T + ph / 2, 1, fg );
    }

    std::vector<double> m_f, m_s11, m_s21;
    double              m_b0 = 0, m_b1 = 0;
    std::string         m_title;
    wxString            m_message;
};


static struct EM_SETTINGS
{
    std::string antenna, net, source, load;
    double      b0 = 0, b1 = 0;
    int         solver = 0, quality = 1;
    bool        farfield = true, whole = false, show = true, any = false;
} s_em;

static const char* NET_FROM_ANTENNA = "(found from the antenna)";


DIALOG_EM_SIMULATION::DIALOG_EM_SIMULATION( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "EM Simulation (openEMS)" ), false )
{
    m_phys = ReadBoard( m_frame->GetBoard() );

    // ---- the settings column
    wxStaticBoxSizer* what = box( m_left, m_leftSizer, _( "What to simulate" ) );
    m_antenna = choiceRow( m_left, what, _( "Antenna:" ) );
    m_antenna->Append( _( "(none: check a feed)" ) );

    for( const PHYS_FP& f : m_phys->footprints )
    {
        if( Rx( f.ref, R"(^(AE|ANT)\d)" ) || Rx( f.lib + " " + f.value, "antenna" ) )
        {
            m_antennas.push_back( f.ref );
            m_antenna->Append( wxString::FromUTF8( f.ref ) );
        }
    }

    {
        wxWindow*     p = what->GetStaticBox();
        wxBoxSizer*   row = new wxBoxSizer( wxHORIZONTAL );
        wxStaticText* label = new wxStaticText( p, wxID_ANY, _( "Feed net:" ) );
        label->SetMinSize( wxSize( FromDIP( 160 ), -1 ) );
        m_net = new wxComboBox( p, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize, 0, nullptr, wxCB_DROPDOWN );
        m_net->Append( wxString::FromUTF8( NET_FROM_ANTENNA ) );
        std::set<std::string> nets;

        for( NETINFO_ITEM* n : m_frame->GetBoard()->GetNetInfo() )
        {
            std::string name = n->GetNetname().ToStdString();

            if( n->GetNetCode() > 0 && !name.empty() && !Rx( name, R"(^\/?unconnected-)" ) )
                nets.insert( name );
        }

        for( const std::string& n : nets )
        {
            m_nets.push_back( n );
            m_net->Append( wxString::FromUTF8( n ) );
        }

        row->Add( label, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
        row->Add( m_net, 1, wxEXPAND );
        what->Add( row, 0, wxEXPAND | wxALL, 3 );
    }

    m_source = textRow( m_left, what, _( "Source pad:" ), wxString::FromUTF8( s_em.source ), _( "found: the chip pin, e.g. U1.12" ) );
    m_load = textRow( m_left, what, _( "Second port:" ), wxString::FromUTF8( s_em.load ), _( "optional second port, e.g. J1.1" ) );

    wxStaticBoxSizer* sweep = box( m_left, m_leftSizer, _( "Sweep" ) );
    m_b0 = textRow( m_left, sweep, _( "Band from (GHz):" ), s_em.b0 > 0 ? wxString::FromUTF8( Js( s_em.b0 ) ) : wxString() );
    m_b1 = textRow( m_left, sweep, _( "Band to (GHz):" ), s_em.b1 > 0 ? wxString::FromUTF8( Js( s_em.b1 ) ) : wxString() );
    m_solver = choiceRow( m_left, sweep, _( "Solver:" ) );
    m_solver->Append( _( "Fast for a feed, 3D for an antenna" ) );
    m_solver->Append( _( "3D (openEMS)" ) );
    m_solver->SetSelection( s_em.solver );
    m_quality = choiceRow( m_left, sweep, _( "3D quality:" ) );
    m_quality->Append( _( "Draft (fast, coarse mesh)" ) );
    m_quality->Append( _( "Normal" ) );
    m_quality->Append( _( "Fine (slow)" ) );
    m_quality->SetSelection( s_em.quality );
    m_farfield = new wxCheckBox( sweep->GetStaticBox(), wxID_ANY, _( "Radiation efficiency and gain (far field)" ) );
    m_farfield->SetValue( s_em.farfield );
    sweep->Add( m_farfield, 0, wxALL, 4 );
    m_whole = new wxCheckBox( sweep->GetStaticBox(), wxID_ANY, _( "Simulate the whole board" ) );
    m_whole->SetValue( s_em.whole );
    m_whole->SetToolTip( _( "By default the whole board is simulated when it is small, else the antenna and feed with a margin" ) );
    sweep->Add( m_whole, 0, wxALL, 4 );

    m_showOnBoard = new wxCheckBox( m_left, wxID_ANY, _( "Show the region and ports on the board" ) );
    m_showOnBoard->SetValue( s_em.show );
    m_leftSizer->Add( m_showOnBoard, 0, wxALL, 6 );

    note( m_left, m_leftSizer,
          _( "A feed (a chip antenna's, or a line between two ports) is solved here in a moment: each track's "
             "cross-section by the field solver, the tracks, vias and matching parts cascaded as transmission lines. "
             "A printed antenna radiates, so it goes to openEMS, which solves the copper, vias and stackup in 3D (a few "
             "minutes): on the Junction server for an online board, else with openEMS on this computer." ) );

    // ---- the result column: what was found first, then the verdict (the base's Result box), the plot and lines
    wxStaticBoxSizer* found = new wxStaticBoxSizer( wxVERTICAL, m_right, _( "Found on the board" ) );
    m_found = new HTML_WINDOW( found->GetStaticBox(), wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 120 ) ) );
    found->Add( m_found, 1, wxEXPAND | wxALL, 2 );
    m_rightSizer->Insert( 0, found, 3, wxEXPAND | wxBOTTOM, 6 );

    // the verdict is a few lines: let what was found and the plot take the room
    if( m_rightSizer->GetItemCount() > 1 )
        m_rightSizer->GetItem( (size_t) 1 )->SetProportion( 2 );

    wxBoxSizer* statusRow = new wxBoxSizer( wxVERTICAL );
    m_status = new wxStaticText( m_right, wxID_ANY, wxEmptyString );
    m_gauge = new wxGauge( m_right, wxID_ANY, 1000, wxDefaultPosition, wxSize( -1, FromDIP( 10 ) ) );
    m_gauge->Hide();
    statusRow->Add( m_status, 0, wxEXPAND | wxBOTTOM, 3 );
    statusRow->Add( m_gauge, 0, wxEXPAND );
    m_rightSizer->Add( statusRow, 0, wxEXPAND | wxBOTTOM, 6 );

    wxStaticBoxSizer* plotBox = box( m_right, m_rightSizer, _( "S-parameters" ) );
    m_plot = new EM_PLOT_PANEL( plotBox->GetStaticBox(), FromDIP( 250 ) );
    m_plot->Clear( _( "Run to see S11 over the sweep." ) );
    plotBox->Add( m_plot, 1, wxEXPAND | wxALL, 2 );
    m_rightSizer->GetItem( plotBox )->SetProportion( 6 );

    m_sections = list( m_right, m_rightSizer, _( "Feed sections (transmission-line solve)" ),
                       { _( "Layer" ), _( "Length (mm)" ), _( "Width (mm)" ), _( "Z0 (Ω)" ), _( "εeff" ), _( "Gap (mm)" ) }, 90 );

    // ---- Stop and Save Touchstone beside Run
    wxSizer* buttons = m_runButton->GetContainingSizer();
    m_saveButton = new wxButton( this, wxID_ANY, _( "Save Touchstone..." ) );
    m_stopButton = new wxButton( this, wxID_ANY, _( "Stop" ) );
    buttons->Insert( 1, m_saveButton, 0, wxALL, 5 );
    buttons->Insert( 2, m_stopButton, 0, wxALL, 5 );
    m_saveButton->Disable();
    m_stopButton->Disable();
    m_saveButton->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { saveTouchstone(); } );
    m_stopButton->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { stop3d(); } );

    // ---- the last settings
    int a = 0;

    for( size_t i = 0; i < m_antennas.size(); i++ )
    {
        if( m_antennas[i] == s_em.antenna )
            a = (int) i + 1;
    }

    if( !s_em.any && !m_antennas.empty() )
        a = 1;

    m_antenna->SetSelection( a );
    m_net->SetValue( s_em.net.empty() ? wxString::FromUTF8( NET_FROM_ANTENNA ) : wxString::FromUTF8( s_em.net ) );

    auto again = [this]( wxCommandEvent& e )
    {
        e.Skip();
        CallAfter( [this]() { preview(); } );
    };

    m_antenna->Bind( wxEVT_CHOICE, again );
    m_net->Bind( wxEVT_COMBOBOX, again );
    m_net->Bind( wxEVT_TEXT_ENTER, again );
    m_whole->Bind( wxEVT_CHECKBOX, again );

    for( wxTextCtrl* t : { m_source, m_load, m_b0, m_b1 } )
    {
        t->Bind( wxEVT_KILL_FOCUS, [this]( wxFocusEvent& e ) { e.Skip(); CallAfter( [this]() { preview(); } ); } );
        t->Bind( wxEVT_TEXT_ENTER, again );
    }

    m_showOnBoard->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { restyle(); } );

    m_tick.SetOwner( m_status );
    m_status->Bind( wxEVT_TIMER, &DIALOG_EM_SIMULATION::onTick, this );
    Bind( wxEVT_END_PROCESS, &DIALOG_EM_SIMULATION::onProcessEnd, this );

    setSummary( _( "Run to solve the feed or simulate the antenna." ) );
    m_runButton->Disable();

    SetSize( FromDIP( wxSize( 1080, 820 ) ) );
    finishDialogSettings();
    CallAfter( [this]() { preview(); } );
}


DIALOG_EM_SIMULATION::~DIALOG_EM_SIMULATION()
{
    m_tick.Stop();

    if( m_proc )
    {
        // the run is ours to end: a closed dialog has no one to show it to
        wxProcess::Kill( m_pid, wxSIGTERM, wxKILL_CHILDREN );
        m_proc->Detach();
        m_proc = nullptr;
    }

    if( m_where == SERVER && !m_job.IsEmpty() )
    {
        wxString server = m_server, token = m_token, job = m_job;
        std::thread( [server, token, job]() { COLLAB_REST::CallJson( server, token, wxS( "DELETE" ), wxS( "/api/em/" ) + job ); } )
                .detach();
    }

    if( m_request.valid() )
        m_request.wait();
}


EM_OPTIONS DIALOG_EM_SIMULATION::options() const
{
    EM_OPTIONS o;
    int        a = m_antenna->GetSelection();

    if( a > 0 && a <= (int) m_antennas.size() )
        o.antenna = m_antennas[a - 1];

    std::string net = m_net->GetValue().Strip( wxString::both ).ToStdString();

    if( net != NET_FROM_ANTENNA )
        o.net = net;

    o.source = m_source->GetValue().Strip( wxString::both ).ToStdString();
    o.load = m_load->GetValue().Strip( wxString::both ).ToStdString();
    o.mode = o.antenna.empty() ? "line" : "auto";
    double b0 = numOf( m_b0, 0 ), b1 = numOf( m_b1, 0 );

    if( b0 > 0 && b1 > b0 )
    {
        o.band0 = b0 * 1e9;
        o.band1 = b1 * 1e9;
    }

    static const char* Q[] = { "draft", "normal", "fine" };
    o.quality = Q[std::clamp( m_quality->GetSelection(), 0, 2 )];
    o.farfield = m_farfield->GetValue();

    if( m_whole->GetValue() )
        o.wholeBoard = true;

    return o;
}


void DIALOG_EM_SIMULATION::remember()
{
    EM_OPTIONS o = options();
    s_em.antenna = o.antenna;
    s_em.net = o.net;
    s_em.source = o.source;
    s_em.load = o.load;
    s_em.b0 = numOf( m_b0, 0 );
    s_em.b1 = numOf( m_b1, 0 );
    s_em.solver = m_solver->GetSelection();
    s_em.quality = m_quality->GetSelection();
    s_em.farfield = m_farfield->GetValue();
    s_em.whole = m_whole->GetValue();
    s_em.show = m_showOnBoard->GetValue();
    s_em.any = true;
}


void DIALOG_EM_SIMULATION::preview()
{
    if( m_running || m_where != NOWHERE )
        return;

    m_phys = ReadBoard( m_frame->GetBoard() );
    m_plan.reset();
    m_planError.clear();

    try
    {
        m_plan = EmModel( m_frame->GetBoard(), *m_phys, options() );
    }
    catch( const std::exception& e )
    {
        m_planError = wxString::FromUTF8( e.what() );
    }

    if( !m_plan )
    {
        m_found->SetPage( wxS( "<html><body><font color='#cc3333'>" ) + esc( m_planError.ToStdString( wxConvUTF8 ) )
                          + wxS( "</font></body></html>" ) );
        m_runButton->Disable();
        restyle();
        return;
    }

    const json& w = m_plan->what;
    const json& m = m_plan->model;

    if( numOf( m_b0, 0 ) <= 0 && numOf( m_b1, 0 ) <= 0 )
    {
        m_b0->ChangeValue( wxString::FromUTF8( Js( JsRound( w["band_ghz"][0].get<double>() * 1e4 ) / 1e4 ) ) );
        m_b1->ChangeValue( wxString::FromUTF8( Js( JsRound( w["band_ghz"][1].get<double>() * 1e4 ) / 1e4 ) ) );
    }

    auto join = []( const json& a, const char* sep )
    {
        std::string s;

        for( size_t i = 0; i < a.size(); i++ )
            s += ( i ? sep : "" ) + ( a[i].is_string() ? a[i].get<std::string>() : a[i].dump() );

        return s;
    };

    json portLabels = json::array();

    for( const json& p : m["ports"] )
        portLabels.push_back( p["label"] );

    std::string kind = w.contains( "antenna_kind" ) ? " (" + w["antenna_kind"].get<std::string>() + " antenna)" : "";
    std::string html = "<b>" + std::string( w["mode"] == "antenna" ? "Antenna" : "Feed" ) + ":</b> "
                       + esc( m["title"].get<std::string>() + kind ).ToStdString( wxConvUTF8 ) + "<br>";
    html += "<b>Ports:</b> " + esc( join( portLabels, "; " ) ).ToStdString( wxConvUTF8 ) + "<br>";
    html += "<b>Nets:</b> " + esc( join( w["chain_nets"], ", " ) ).ToStdString( wxConvUTF8 );

    if( !w["parts"].empty() )
        html += "; <b>parts:</b> " + esc( join( w["parts"], ", " ) ).ToStdString( wxConvUTF8 );

    html += "<br><b>Region:</b> " + Js( w["region_mm"][0].get<double>() ) + " x " + Js( w["region_mm"][1].get<double>() )
            + " mm on " + join( w["layers"], ", " ) + ( w["whole_board"].get<bool>() ? " (whole board)" : "" ) + "; "
            + std::to_string( m["vias"].size() ) + " vias; stackup " + esc( w["stackup"].get<std::string>() ).ToStdString( wxConvUTF8 );

    for( const std::string& n : m_plan->notes )
        html += "<br><font color='#808080'>" + esc( n ).ToStdString( wxConvUTF8 ) + "</font>";

    m_found->SetPage( wxS( "<html><body>" ) + wxString::FromUTF8( html ) + wxS( "</body></html>" ) );
    m_runButton->Enable();
    restyle();
}


void DIALOG_EM_SIMULATION::restyle()
{
    std::vector<ANALYSIS_OVERLAY::PIN> pins;
    std::vector<ANALYSIS_OVERLAY::SEG> segs;

    if( m_plan )
    {
        const json& m = m_plan->model;
        double      r[4];

        for( int i = 0; i < 4; i++ )
            r[i] = m["region"][i].get<double>();

        KIGFX::COLOR4D blue( 0.25, 0.55, 1.0, 0.9 ), red( 1.0, 0.3, 0.25, 1.0 ), orange( 1.0, 0.65, 0.15, 1.0 );
        segs.push_back( { r[0], r[1], r[2], r[1], 0.1, blue } );
        segs.push_back( { r[2], r[1], r[2], r[3], 0.1, blue } );
        segs.push_back( { r[2], r[3], r[0], r[3], 0.1, blue } );
        segs.push_back( { r[0], r[3], r[0], r[1], 0.1, blue } );

        for( const json& p : m["ports"] )
        {
            double x1 = p["start"][0].get<double>(), y1 = p["start"][1].get<double>(), x2 = p["stop"][0].get<double>(), y2 = p["stop"][1].get<double>();
            pins.push_back( { ( x1 + x2 ) / 2, ( y1 + y2 ) / 2, 0.8, 0.14, red, false } );
            segs.push_back( { x1, y1, x2, y2, 0.12, red } );
        }

        for( const json& l : m["lumped"] )
        {
            double x1 = l["start"][0].get<double>(), y1 = l["start"][1].get<double>(), x2 = l["stop"][0].get<double>(), y2 = l["stop"][1].get<double>();
            pins.push_back( { ( x1 + x2 ) / 2, ( y1 + y2 ) / 2, 0.6, 0.12, orange, false } );
        }
    }

    setPins( std::move( pins ), std::move( segs ) );
}


std::function<void()> DIALOG_EM_SIMULATION::prepareRun( wxString& aError )
{
    if( m_where != NOWHERE )
    {
        aError = _( "A simulation is already running." );
        return nullptr;
    }

    remember();
    preview();

    if( !m_plan )
    {
        aError = m_planError;
        m_status->SetLabel( wxEmptyString );
        return nullptr;
    }

    m_sections->DeleteAllItems();
    m_plot->Clear( _( "Solving…" ) );
    m_saveButton->Disable();
    m_lastResult = json();
    const json& m = m_plan->model;

    // a feed is a transmission line: solved here, in a moment
    if( m["mode"] == "line" && m_plan->circuit && m_solver->GetSelection() == 0 )
    {
        m_lineRun = true;
        m_status->SetLabel( _( "Solving the feed's cross-sections…" ) );
        EM_PLAN plan = *m_plan;
        return [this, plan]() { m_lineAnswer = EmLineAnswer( plan ); };
    }

    m_lineRun = false;
    start3d();

    if( m_where == NOWHERE )
    {
        aError = wxString::FromUTF8( m_runError );
        m_status->SetLabel( wxEmptyString );
        m_plot->Clear( _( "No result: the 3D solve did not start." ) );
        return nullptr;
    }

    return []() {};
}


void DIALOG_EM_SIMULATION::showResult()
{
    if( !m_lineRun )
    {
        // the 3D run goes on: its timer shows it
        if( m_where != NOWHERE )
        {
            m_runButton->Disable();
            setSummary( _( "Simulating…" ) );
        }

        return;
    }

    const json& a = m_lineAnswer;
    const json& res = a["res"];
    std::string secs = res["info"].contains( "seconds" ) ? Js( res["info"]["seconds"].get<double>() ) : "0";
    std::string lines;

    for( const json& s : a["sections"] )
    {
        lines += ( lines.empty() ? "" : "; " ) + Js( s["len_mm"].get<double>() ) + " mm of " + Js( s["w_mm"].get<double>() )
                 + " mm track on " + s["layer"].get<std::string>() + ", " + Js( s["z0"].get<double>() ) + " ohm";
    }

    std::vector<std::string> more = m_plan && m_plan->circuit ? m_plan->circuit->notes : std::vector<std::string>();
    showAnswer( res, a["sections"],
                "Done in " + secs + " s on this computer: the feed as transmission lines (" + lines
                        + "). Solver \"3D (openEMS)\" checks it in full.",
                more );
}


void DIALOG_EM_SIMULATION::showAnswer( const json& res, const json& sections, const std::string& aStatus,
                                       const std::vector<std::string>& aMoreNotes )
{
    std::string mode = res.contains( "info" ) && res["info"].contains( "mode" ) ? res["info"]["mode"].get<std::string>()
                       : m_plan                                               ? m_plan->what["mode"].get<std::string>()
                                                                              : std::string( "antenna" );
    json        v = EmVerdict( res, mode, 50 );
    wxString    html = v["ok"].get<bool>() ? wxS( "<b><font color='#2a8a3a'>" ) + _( "Matched" ) + wxS( "</font></b>" )
                                           : wxS( "<b><font color='#cc3333'>" ) + _( "Needs work" ) + wxS( "</font></b>" );

    for( const json& t : v["verdict"] )
        html += wxS( "<br>" ) + esc( t.get<std::string>() );

    if( v.contains( "match" ) )
    {
        std::string nets;

        for( const json& n : v["match"]["networks"] )
        {
            std::string parts;

            for( const json& p : n["parts"] )
                parts += ( parts.empty() ? "" : ", " ) + p.get<std::string>();

            nets += ( nets.empty() ? "" : "; or " ) + parts + " (" + n["topology"].get<std::string>() + ")";
        }

        char buf[32];
        std::snprintf( buf, sizeof buf, "%.3f", v["match"]["at_hz"].get<double>() / 1e9 );
        html += wxS( "<br>" ) + esc( "A matching network for " + std::string( buf ) + " GHz: " + nets + "." );
    }

    for( const std::string& n : aMoreNotes )
        html += wxS( "<br><font color='#808080'>" ) + esc( n ) + wxS( "</font>" );

    setSummary( html );
    m_status->SetLabel( wxString::FromUTF8( aStatus ) );
    m_status->Wrap( m_right->GetClientSize().x - FromDIP( 10 ) );

    m_lastTitle = m_plan ? m_plan->model["title"].get<std::string>() : std::string( "openEMS" );
    m_plot->Set( res, m_lastTitle );
    m_lastResult = res;
    m_saveButton->Enable( !EmTouchstone( res, m_lastTitle ).first.empty() );

    m_sections->DeleteAllItems();

    for( const json& s : sections )
    {
        long row = m_sections->InsertItem( m_sections->GetItemCount(), wxString::FromUTF8( s["layer"].get<std::string>() ) );
        m_sections->SetItem( row, 1, wxString::FromUTF8( Js( s["len_mm"].get<double>() ) ) );
        m_sections->SetItem( row, 2, wxString::FromUTF8( Js( s["w_mm"].get<double>() ) ) );
        m_sections->SetItem( row, 3, wxString::FromUTF8( Js( s["z0"].get<double>() ) ) );
        m_sections->SetItem( row, 4, wxString::FromUTF8( Js( s["eeff"].get<double>() ) ) );
        m_sections->SetItem( row, 5, s.contains( "gap_mm" ) ? wxString::FromUTF8( Js( std::round( s["gap_mm"].get<double>() * 1000 ) / 1000 ) ) : wxString( wxS( "-" ) ) );
    }

    Layout();
}


// ---------------------------------------------------------------- the 3D solve

static wxString runnerPath()
{
    wxString env;

    if( wxGetEnv( wxS( "JUNCTION_EM_RUNNER" ), &env ) && wxFileName::FileExists( env ) )
        return env;

    wxFileName fn( PATHS::GetStockDataPath(), wxS( "junction_em.py" ) );
    fn.AppendDir( wxS( "em" ) );

    if( fn.FileExists() )
        return fn.GetFullPath();

#ifdef JUNCTION_EM_RUNNER_SOURCE
    // a build run from its own tree
    if( wxFileName::FileExists( wxS( JUNCTION_EM_RUNNER_SOURCE ) ) )
        return wxS( JUNCTION_EM_RUNNER_SOURCE );
#endif

    return wxEmptyString;
}


/// A Python that can import openEMS on this computer, found once (empty when there is none).
static wxString emPython()
{
    static bool     s_looked = false;
    static wxString s_found;

    if( s_looked )
        return s_found;

    s_looked = true;
    std::vector<wxString> candidates;
    wxString              env, home = wxGetHomeDir();

    if( wxGetEnv( wxS( "JUNCTION_EM_PYTHON" ), &env ) && !env.IsEmpty() )
        candidates.push_back( env );

#ifdef __WXMSW__
    candidates.push_back( wxS( "C:\\openEMS\\python\\python.exe" ) );
    candidates.push_back( home + wxS( "\\openEMS\\venv\\Scripts\\python.exe" ) );
    candidates.push_back( wxS( "python" ) );
    candidates.push_back( wxS( "py" ) );
#else
    candidates.push_back( wxS( "/opt/openEMS/venv/bin/python" ) );
    candidates.push_back( home + wxS( "/opt/openEMS/venv/bin/python" ) );
    candidates.push_back( home + wxS( "/openEMS/venv/bin/python" ) );
    candidates.push_back( wxS( "/opt/homebrew/bin/python3" ) );
    candidates.push_back( wxS( "/usr/local/bin/python3" ) );
    candidates.push_back( wxS( "python3" ) );
#endif

    for( const wxString& py : candidates )
    {
        if( py.Contains( wxFileName::GetPathSeparator() ) && !wxFileName::FileExists( py ) )
            continue;

        wxArrayString out, err;
        long rc = wxExecute( wxS( "\"" ) + py + wxS( "\" -I -c \"import openEMS, CSXCAD\"" ), out, err,
                             wxEXEC_SYNC | wxEXEC_HIDE_CONSOLE | wxEXEC_NOEVENTS );

        if( rc == 0 )
        {
            s_found = py;
            break;
        }
    }

    return s_found;
}


void DIALOG_EM_SIMULATION::setBusy( bool aBusy )
{
    m_runButton->Enable( !aBusy );
    m_stopButton->Enable( aBusy );
    m_gauge->Show( aBusy );
    m_gauge->SetValue( 0 );
    Layout();
}


void DIALOG_EM_SIMULATION::start3d()
{
    m_runError.clear();
    m_progress = 0;
    m_peakSeen = false;
    m_phase.clear();
    m_mesh = json();
    m_log.clear();
    m_job.clear();
    m_started = wxGetLocalTime();

    json model = m_plan->model;
    std::string q = model.value( "quality", std::string( "normal" ) );
    m_endDb = model.contains( "end_db" ) && model["end_db"].is_number() ? model["end_db"].get<double>()
                                                                        : q == "draft" ? 30 : q == "fine" ? 50 : 40;

    // an online board: openEMS on the Junction server
    PCB_COLLAB_TOOL* collab = m_frame->GetToolManager()->GetTool<PCB_COLLAB_TOOL>();
    wxString         docId = collab ? collab->DocId() : wxString();

    if( !docId.IsEmpty() )
    {
        m_where = SERVER;
        m_server = COLLAB_SESSION::ServerUrl();
        m_token = COLLAB_AUTH::StoredToken( m_server );
        wxString server = m_server, token = m_token;
        m_requestKind = "start";
        m_request = std::async( std::launch::async,
                                [server, token, docId, model]() -> json
                                {
                                    COLLAB_REST::ERROR_INFO err;
                                    auto avail = COLLAB_REST::CallJson( server, token, wxS( "GET" ), wxS( "/api/em" ), nullptr, &err );

                                    if( !avail )
                                        return { { "error", "Could not reach the server: "
                                                                    + COLLAB_REST::DescribeError( err ).ToStdString( wxConvUTF8 ) } };

                                    if( !avail->value( "available", false ) )
                                        return { { "error", "This server cannot run openEMS (it is not installed there)." } };

                                    json body = { { "model", model } };
                                    auto r = COLLAB_REST::CallJson( server, token, wxS( "POST" ),
                                                                    wxS( "/api/docs/" ) + docId + wxS( "/em" ), &body, &err );

                                    if( !r )
                                        return { { "error", "Could not start: "
                                                                    + COLLAB_REST::DescribeError( err ).ToStdString( wxConvUTF8 ) } };

                                    return *r;
                                } );
        m_status->SetLabel( _( "Starting on the Junction server…" ) );
        setBusy( true );
        m_tick.Start( 300 );
        return;
    }

    // else openEMS on this computer
    wxString runner = runnerPath();
    wxString py = emPython();

    if( runner.IsEmpty() )
    {
        m_runError = "The openEMS runner (em/junction_em.py) is missing from this installation.";
        return;
    }

    if( py.IsEmpty() )
    {
        m_runError = "openEMS is not installed on this computer, so the 3D solve cannot run here. Open the board as an "
                     "online project to run it on the Junction server, or install openEMS with its Python module "
                     "(https://docs.openems.de) and set JUNCTION_EM_PYTHON to that Python.";
        return;
    }

    wxFileName dir( wxStandardPaths::Get().GetTempDir(), wxEmptyString );
    dir.AppendDir( wxString::Format( wxS( "junction-em-%lu-%lld" ), wxGetProcessId(), (long long) wxGetUTCTimeMillis().GetValue() ) );

    if( !dir.Mkdir( wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
    {
        m_runError = "Could not make a folder for the run in " + wxStandardPaths::Get().GetTempDir().ToStdString( wxConvUTF8 ) + ".";
        return;
    }

    m_workDir = dir.GetPath();
    wxFFile f( m_workDir + wxFileName::GetPathSeparator() + wxS( "model.json" ), wxS( "wb" ) );

    if( !f.IsOpened() || !f.Write( wxString::FromUTF8( model.dump() ), wxConvUTF8 ) )
    {
        m_runError = "Could not write the model for openEMS.";
        return;
    }

    f.Close();

    wxExecuteEnv env;
    wxGetEnvMap( &env.env );
    env.env[wxS( "PYTHONUNBUFFERED" )] = wxS( "1" );
    env.env[wxS( "MPLBACKEND" )] = wxS( "Agg" );
    env.cwd = m_workDir;

    wxString    model_path = m_workDir + wxFileName::GetPathSeparator() + wxS( "model.json" );
    wxString    sim = m_workDir + wxFileName::GetPathSeparator() + wxS( "sim" );
    const wxString args[] = { py, wxS( "-I" ), runner, model_path, sim };
    std::vector<const wchar_t*> argv;

    for( const wxString& a : args )
        argv.push_back( a.wc_str() );

    argv.push_back( nullptr );

    m_proc = new wxProcess( this );
    m_proc->Redirect();
    m_outBuf.clear();
    m_errBuf.clear();
    m_localEnded = false;
    m_pid = wxExecute( argv.data(), wxEXEC_ASYNC | wxEXEC_HIDE_CONSOLE | wxEXEC_MAKE_GROUP_LEADER, m_proc, &env );

    if( m_pid <= 0 )
    {
        delete m_proc;
        m_proc = nullptr;
        m_runError = "openEMS could not be started (" + py.ToStdString( wxConvUTF8 ) + ").";
        return;
    }

    m_where = LOCAL;
    m_status->SetLabel( _( "Starting openEMS on this computer…" ) );
    setBusy( true );
    m_tick.Start( 500 );
}


void DIALOG_EM_SIMULATION::stop3d()
{
    if( m_where == SERVER && !m_job.IsEmpty() )
    {
        wxString server = m_server, token = m_token, job = m_job;
        std::thread( [server, token, job]() { COLLAB_REST::CallJson( server, token, wxS( "DELETE" ), wxS( "/api/em/" ) + job ); } )
                .detach();
        m_status->SetLabel( _( "Stopping…" ) );
    }
    else if( m_where == LOCAL && m_proc )
    {
        m_runError = "Stopped.";
        wxProcess::Kill( m_pid, wxSIGTERM, wxKILL_CHILDREN );
    }
}


/// src/em_sim.rs follow: the runner's own "JEM ..." lines and openEMS's energy lines, as progress.
void DIALOG_EM_SIMULATION::follow( const std::string& aLine )
{
    std::string line = aLine;

    while( !line.empty() && ( line.back() == '\r' || line.back() == ' ' ) )
        line.pop_back();

    if( line.empty() )
        return;

    if( line.rfind( "JEM ", 0 ) == 0 )
    {
        std::string rest = line.substr( 4 );
        size_t      sp = rest.find( ' ' );
        std::string what = rest.substr( 0, sp ), arg = sp == std::string::npos ? "" : rest.substr( sp + 1 );

        if( what == "phase" )
        {
            m_phase = arg;
            double at = arg == "model" ? 0.02 : arg == "solve" ? 0.08 : arg == "ports" ? 0.92 : arg == "farfield" ? 0.95 : 0;
            m_progress = std::max( m_progress, at );
        }
        else if( what == "mesh" )
        {
            m_mesh = json::parse( arg, nullptr, false );
        }
        else if( what == "error" )
        {
            json e = json::parse( arg, nullptr, false );
            m_runError = e.is_string() ? e.get<std::string>() : arg;
        }
    }
    else if( line.find( "Timestep:" ) != std::string::npos && line.find( "dB)" ) != std::string::npos )
    {
        size_t      open = line.rfind( '(' );
        std::string t = open == std::string::npos ? "" : line.substr( open + 1 ), digits;

        for( char c : t )
        {
            if( c == ')' || c == 'd' )
                break;

            if( c != '-' && c != ' ' )
                digits += c;
        }

        double db = 0;

        try
        {
            db = std::stod( digits );
        }
        catch( ... )
        {
            db = 0;
        }

        if( db > 0.5 )
            m_peakSeen = true;

        if( m_peakSeen )
            m_progress = std::max( m_progress, 0.08 + 0.84 * std::clamp( db / m_endDb, 0.0, 1.0 ) );
    }

    if( m_log.size() >= 40 )
        m_log.erase( m_log.begin() );

    m_log.push_back( line.substr( 0, 300 ) );
}


void DIALOG_EM_SIMULATION::readLocalOutput()
{
    if( !m_proc )
        return;

    auto drain = [this]( wxInputStream* in, std::string& buf )
    {
        if( !in )
            return;

        char chunk[4096];

        while( in->CanRead() )
        {
            in->Read( chunk, sizeof chunk );
            size_t n = in->LastRead();

            if( !n )
                break;

            buf.append( chunk, n );
        }

        size_t nl;

        while( ( nl = buf.find( '\n' ) ) != std::string::npos )
        {
            follow( buf.substr( 0, nl ) );
            buf.erase( 0, nl + 1 );
        }
    };

    drain( m_proc->GetInputStream(), m_outBuf );
    drain( m_proc->GetErrorStream(), m_errBuf );
}


void DIALOG_EM_SIMULATION::onProcessEnd( wxProcessEvent& aEvent )
{
    readLocalOutput();

    if( !m_outBuf.empty() )
        follow( m_outBuf );

    if( !m_errBuf.empty() )
        follow( m_errBuf );

    m_localStatus = aEvent.GetExitCode();
    m_localEnded = true;
    delete m_proc;
    m_proc = nullptr;
}


void DIALOG_EM_SIMULATION::onTick( wxTimerEvent& )
{
    long long ran = wxGetLocalTime() - m_started;

    if( m_where == LOCAL )
    {
        readLocalOutput();

        if( m_localEnded )
        {
            if( m_localStatus == 0 )
            {
                wxFFile  f( m_workDir + wxFileName::GetPathSeparator() + wxS( "sim" ) + wxFileName::GetPathSeparator()
                                   + wxS( "result.json" ),
                            wxS( "rb" ) );
                wxString text;

                if( f.IsOpened() && f.ReadAll( &text, wxConvUTF8 ) )
                {
                    json res = json::parse( text.ToStdString( wxConvUTF8 ), nullptr, false );

                    if( res.is_object() )
                        return finish3d( res, wxEmptyString );
                }

                return finish3d( json(), _( "openEMS finished without a result." ) );
            }

            std::string said = !m_runError.empty() ? m_runError : !m_log.empty() ? m_log.back() : "openEMS stopped";
            return finish3d( json(), wxString::FromUTF8( said ) );
        }

        std::string cells = m_mesh.is_object() && m_mesh.contains( "cells" ) && m_mesh["cells"].is_number()
                                    ? wxString::Format( wxS( ", %.2f M cells" ), m_mesh["cells"].get<double>() / 1e6 ).ToStdString()
                                    : "";
        m_status->SetLabel( wxString::FromUTF8( "Solving on this computer: " + m_phase + " "
                                                + std::to_string( (int) JsRound( m_progress * 100 ) ) + " %" + cells
                                                + ", " + std::to_string( ran ) + " s" ) );
        m_gauge->SetValue( (int) ( m_progress * 1000 ) );
        return;
    }

    if( m_where != SERVER )
    {
        m_tick.Stop();
        return;
    }

    if( m_request.valid() )
    {
        if( m_request.wait_for( std::chrono::seconds( 0 ) ) != std::future_status::ready )
            return;

        json r = m_request.get();

        if( r.contains( "error" ) )
            return finish3d( json(), wxString::FromUTF8( r["error"].get<std::string>() ) );

        if( m_requestKind == "start" )
        {
            m_job = wxString::FromUTF8( r.value( "job", std::string() ) );
        }
        else
        {
            std::string st = r.value( "state", std::string() );
            double      pct = r.value( "progress", 0.0 );

            if( st == "done" && r.contains( "result" ) )
            {
                return finish3d( r["result"], wxEmptyString );
            }
            else if( st == "failed" )
            {
                std::string why = r.contains( "error" ) && r["error"].is_string() ? r["error"].get<std::string>() : "openEMS stopped";
                return finish3d( json(), wxString::FromUTF8( "The simulation failed: " + why ) );
            }
            else if( st == "cancelled" )
            {
                return finish3d( json(), _( "Stopped." ) );
            }
            else if( st == "queued" )
            {
                m_status->SetLabel( wxString::Format( _( "Waiting for the solver (another run is ahead)… %d s" ),
                                                      (int) r.value( "waited_s", 0.0 ) ) );
            }
            else
            {
                std::string cells = r.contains( "mesh" ) && r["mesh"].is_object() && r["mesh"].contains( "cells" )
                                            ? wxString::Format( wxS( ", %.2f M cells" ), r["mesh"]["cells"].get<double>() / 1e6 ).ToStdString()
                                            : "";
                m_status->SetLabel( wxString::FromUTF8( "Solving on the Junction server: " + r.value( "phase", std::string() ) + " "
                                                        + std::to_string( (int) JsRound( pct * 100 ) ) + " %" + cells + ", "
                                                        + std::to_string( (int) r.value( "ran_s", 0.0 ) ) + " s" ) );
            }

            m_gauge->SetValue( (int) ( pct * 1000 ) );
        }

        m_tick.Start( 2000 );
    }

    if( m_job.IsEmpty() )
        return;

    // the next look at the run
    wxString server = m_server, token = m_token, job = m_job;
    m_requestKind = "poll";
    m_request = std::async( std::launch::async,
                            [server, token, job]() -> json
                            {
                                COLLAB_REST::ERROR_INFO err;
                                auto r = COLLAB_REST::CallJson( server, token, wxS( "GET" ), wxS( "/api/em/" ) + job, nullptr, &err );

                                if( !r )
                                    return { { "error", "Lost the run: " + COLLAB_REST::DescribeError( err ).ToStdString( wxConvUTF8 ) } };

                                return *r;
                            } );
}


void DIALOG_EM_SIMULATION::finish3d( const json& aResult, const wxString& aError )
{
    m_tick.Stop();
    WHERE where = m_where;
    m_where = NOWHERE;
    m_job.clear();
    setBusy( false );

    if( !m_workDir.IsEmpty() )
    {
        wxFileName::Rmdir( m_workDir, wxPATH_RMDIR_RECURSIVE );
        m_workDir.clear();
    }

    if( !aError.IsEmpty() )
    {
        m_status->SetLabel( aError );
        setSummary( wxS( "<font color='#cc3333'>" ) + esc( aError.ToStdString( wxConvUTF8 ) ) + wxS( "</font>" ) );
        m_plot->Clear( wxEmptyString );
        return;
    }

    json        info = aResult.contains( "info" ) ? aResult["info"] : json::object();
    std::string secs = info.contains( "seconds" ) && info["seconds"].is_number() ? Js( info["seconds"].get<double>() )
                                                                                 : std::to_string( wxGetLocalTime() - m_started );
    std::string mesh;

    if( info.contains( "cells" ) && info["cells"].is_number() )
    {
        char buf[96];
        std::snprintf( buf, sizeof buf, " (%.2f M cells, %s mm finest cell)", info["cells"].get<double>() / 1e6,
                       info.contains( "fine_cell_mm" ) ? Js( info["fine_cell_mm"].get<double>() ).c_str() : "-" );
        mesh = buf;
    }

    std::string where_ = where == SERVER ? " on the Junction server" : " on this computer";
    std::vector<std::string> notes;

    if( info.value( "coarsened", false ) )
        notes.push_back( "The cell budget of this quality made the mesh coarser than asked; quality \"fine\" resolves more." );

    notes.push_back( "openEMS (FDTD, https://github.com/thliebig/openEMS), copper as perfect conductor, dielectric losses "
                     "from the stackup's loss tangent." );
    showAnswer( aResult, json::array(), "Done in " + secs + " s" + mesh + where_ + ".", notes );
}


void DIALOG_EM_SIMULATION::saveTouchstone()
{
    auto [name, text] = EmTouchstone( m_lastResult, m_lastTitle );

    if( name.empty() )
        return;

    wxString     ext = wxFileName( wxString::FromUTF8( name ) ).GetExt();
    wxFileDialog dlg( this, _( "Save Touchstone File" ), wxFileName( m_frame->GetBoard()->GetFileName() ).GetPath(),
                      wxString::FromUTF8( name ), wxString::Format( _( "Touchstone files (*.%s)|*.%s" ), ext, ext ),
                      wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    wxFFile f( dlg.GetPath(), wxS( "wb" ) );

    if( !f.IsOpened() || !f.Write( wxString::FromUTF8( text ), wxConvUTF8 ) )
        wxMessageBox( _( "Could not write the file." ), _( "Save Touchstone File" ), wxOK | wxICON_ERROR, this );
}
