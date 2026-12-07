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

#include "dialog_board_analysis.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <regex>
#include <set>

#include <base_units.h>
#include <board.h>
#include <board_commit.h>
#include <pcb_track.h>
#include <pcb_edit_frame.h>
#include <pcb_draw_panel_gal.h>
#include <view/view.h>
#include <widgets/html_window.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/dcbuffer.h>
#include <wx/listctrl.h>
#include <wx/panel.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/splitter.h>
#include <wx/statbox.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>

using namespace ANALYSIS;

// ---------------------------------------------------------------- what the dialogs remember between openings

namespace
{
struct PI_SAVED
{
    wxString net, source, loads;
    double   current = 1, maxPct = 3, rise = 10, cell = 0;
    int      what = 0;
    bool     show = true;
} s_pi;

struct TH_SAVED
{
    wxString powers, rails, limits;
    bool     couple = true, show = true;
    double   ambient = 25, airflow = 0, boardMax = 105, cell = 0;
} s_th;


/// "U1=0.8, U3=250mW" or "+3V3=0.5, VBUS=1.2A": name to value, an m before the unit dividing by 1000.
std::vector<std::pair<std::string, double>> parseValues( const wxString& aText, const char* aUnit )
{
    std::vector<std::pair<std::string, double>> out;
    std::string unit = aUnit;
    std::regex  re( std::string( R"(^\s*([^=:,;\s]+)\s*[=:]\s*([\d.eE+-]+)\s*(m?)\s*(?:)" )
                            + ( unit == "C" ? "°?C" : unit ) + R"()?\s*$)",
                    std::regex::icase );
    std::string text = aText.ToStdString();
    size_t      start = 0;

    while( start <= text.size() )
    {
        size_t end = text.find_first_of( ",;\n", start );

        if( end == std::string::npos )
            end = text.size();

        std::string part = text.substr( start, end - start );
        std::smatch m;

        if( std::regex_match( part, m, re ) )
        {
            double v = std::atof( m[2].str().c_str() );

            if( m[3].length() && unit != "C" )
                v *= 1e-3;

            std::string key = m[1].str();

            if( std::isfinite( v ) )
                out.emplace_back( key, v );
        }

        start = end + 1;
    }

    return out;
}
} // namespace


// ---------------------------------------------------------------- the map picture

class ANALYSIS_MAP_PANEL : public wxPanel
{
public:
    ANALYSIS_MAP_PANEL( wxWindow* aParent ) :
            wxPanel( aParent, wxID_ANY, wxDefaultPosition, wxSize( -1, 240 ), wxFULL_REPAINT_ON_RESIZE )
    {
        SetBackgroundStyle( wxBG_STYLE_PAINT );
        Bind( wxEVT_PAINT, &ANALYSIS_MAP_PANEL::onPaint, this );
    }

    void Set( const LAYER_MAP* aMap, double aLo, double aHi, const wxString& aTitle, const wxString& aUnit,
              const RINGS& aOutline, const std::vector<ANALYSIS_OVERLAY::STROKE>& aStrokes,
              const std::vector<ANALYSIS_OVERLAY::MARK>& aMarks )
    {
        m_has = aMap != nullptr;

        if( aMap )
            m_map = *aMap;

        m_lo = aLo;
        m_hi = aHi;
        m_title = aTitle;
        m_unit = aUnit;
        m_outline = aOutline;
        m_strokes = aStrokes;
        m_marks = aMarks;
        Refresh();
    }

private:
    void onPaint( wxPaintEvent& )
    {
        wxAutoBufferedPaintDC dc( this );
        const wxSize          sz = GetClientSize();
        dc.SetBackground( wxBrush( wxColour( 17, 17, 17 ) ) );
        dc.Clear();

        if( !m_has )
        {
            dc.SetTextForeground( wxColour( 200, 200, 200 ) );
            dc.DrawText( _( "The map shows here after a run." ), 10, 10 );
            return;
        }

        const int legend = 70;
        const int top = 22;

        // the frame: the outline when there is one, else the map
        double fx0 = m_map.x0, fy0 = m_map.y0, fx1 = m_map.x0 + m_map.nx * m_map.h, fy1 = m_map.y0 + m_map.ny * m_map.h;

        if( !m_outline.empty() )
        {
            fx0 = fy0 = INFINITY;
            fx1 = fy1 = -INFINITY;

            for( const RING& r : m_outline )
            {
                for( const PT& p : r )
                {
                    fx0 = std::min( fx0, p.x );
                    fy0 = std::min( fy0, p.y );
                    fx1 = std::max( fx1, p.x );
                    fy1 = std::max( fy1, p.y );
                }
            }
        }

        fx0 -= 1;
        fy0 -= 1;
        fx1 += 1;
        fy1 += 1;

        const double sc = std::min( ( sz.x - legend - 8.0 ) / ( fx1 - fx0 ), ( sz.y - top - 6.0 ) / ( fy1 - fy0 ) );

        if( !( sc > 0 ) )
            return;

        const double ox = 4, oy = top;
        auto X = [&]( double x ) { return ox + ( x - fx0 ) * sc; };
        auto Y = [&]( double y ) { return oy + ( y - fy0 ) * sc; };

        // the cells as an image, one pixel per cell, scaled up without smoothing
        if( m_map.nx > 0 && m_map.ny > 0 )
        {
            wxImage img( m_map.nx, m_map.ny );
            img.InitAlpha();
            unsigned char* rgb = img.GetData();
            unsigned char* alpha = img.GetAlpha();

            for( int c = 0; c < m_map.nx * m_map.ny; c++ )
            {
                float v = m_map.v[c];

                if( !std::isfinite( v ) )
                {
                    alpha[c] = 0;
                    continue;
                }

                KIGFX::COLOR4D col = ANALYSIS_OVERLAY::ColourOf( v, m_lo, m_hi, 1 );
                rgb[3 * c] = (unsigned char) std::lround( col.r * 255 );
                rgb[3 * c + 1] = (unsigned char) std::lround( col.g * 255 );
                rgb[3 * c + 2] = (unsigned char) std::lround( col.b * 255 );
                alpha[c] = 255;
            }

            int w = std::max( 1, (int) std::lround( m_map.nx * m_map.h * sc ) );
            int h = std::max( 1, (int) std::lround( m_map.ny * m_map.h * sc ) );
            img.Rescale( w, h, wxIMAGE_QUALITY_NEAREST );
            dc.DrawBitmap( wxBitmap( img ), (int) std::lround( X( m_map.x0 ) ), (int) std::lround( Y( m_map.y0 ) ), true );
        }

        for( const ANALYSIS_OVERLAY::STROKE& s : m_strokes )
        {
            KIGFX::COLOR4D col = ANALYSIS_OVERLAY::ColourOf( s.v, m_lo, m_hi, 1 );
            dc.SetPen( wxPen( col.ToColour(), std::max( 1, (int) std::lround( s.w * sc ) ) ) );
            dc.DrawLine( (int) X( s.x1 ), (int) Y( s.y1 ), (int) X( s.x2 ), (int) Y( s.y2 ) );
        }

        dc.SetBrush( *wxTRANSPARENT_BRUSH );
        dc.SetPen( wxPen( wxColour( 154, 154, 154 ), 1 ) );

        for( const RING& r : m_outline )
        {
            std::vector<wxPoint> pts;

            for( const PT& p : r )
                pts.emplace_back( (int) X( p.x ), (int) Y( p.y ) );

            if( pts.size() > 1 )
            {
                pts.push_back( pts.front() );
                dc.DrawLines( (int) pts.size(), pts.data() );
            }
        }

        for( const ANALYSIS_OVERLAY::MARK& mk : m_marks )
        {
            dc.SetPen( wxPen( mk.alert ? wxColour( 255, 64, 64 ) : *wxWHITE, 2 ) );
            dc.DrawCircle( (int) X( mk.x ), (int) Y( mk.y ), 4 );
        }

        // the scale
        const int lx = sz.x - legend + 8, ly0 = top, ly1 = sz.y - 22;

        for( int y = ly0; y < ly1; y++ )
        {
            unsigned char r, g, b;
            Ramp( 1.0 - double( y - ly0 ) / std::max( 1, ly1 - ly0 ), r, g, b );
            dc.SetPen( wxPen( wxColour( r, g, b ) ) );
            dc.DrawLine( lx, y, lx + 14, y );
        }

        auto fmt = []( double v )
        {
            return wxString::FromUTF8( Num( v, std::abs( v ) >= 100 ? 0 : std::abs( v ) >= 10 ? 1 : 2 ) );
        };

        dc.SetTextForeground( wxColour( 221, 221, 221 ) );
        dc.DrawText( fmt( m_hi ), lx + 18, ly0 - 2 );
        dc.DrawText( fmt( m_lo ), lx + 18, ly1 - 12 );
        dc.DrawText( m_unit, lx, ly1 + 4 );
        dc.DrawText( m_title, 6, 3 );
    }

    bool                                  m_has = false;
    LAYER_MAP                             m_map;
    double                                m_lo = 0, m_hi = 1;
    wxString                              m_title, m_unit;
    RINGS                                 m_outline;
    std::vector<ANALYSIS_OVERLAY::STROKE> m_strokes;
    std::vector<ANALYSIS_OVERLAY::MARK>   m_marks;
};


// ---------------------------------------------------------------- the shared frame of both dialogs

DIALOG_BOARD_ANALYSIS::DIALOG_BOARD_ANALYSIS( PCB_EDIT_FRAME* aFrame, const wxString& aTitle, bool aWithMap ) :
        DIALOG_SHIM( aFrame, wxID_ANY, aTitle, wxDefaultPosition, wxSize( 1060, 780 ),
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER | wxMAXIMIZE_BOX ),
        m_frame( aFrame ),
        m_poll( this )
{
    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );
    wxBoxSizer* columns = new wxBoxSizer( wxHORIZONTAL );

    m_left = new wxPanel( this );
    m_leftSizer = new wxBoxSizer( wxVERTICAL );
    m_left->SetSizer( m_leftSizer );
    m_left->SetMinSize( wxSize( FromDIP( 330 ), -1 ) );

    m_right = new wxPanel( this );
    m_rightSizer = new wxBoxSizer( wxVERTICAL );
    m_right->SetSizer( m_rightSizer );

    wxStaticBoxSizer* result = box( m_right, m_rightSizer, _( "Result" ) );
    m_summary = new HTML_WINDOW( result->GetStaticBox(), wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 150 ) ) );
    result->Add( m_summary, 1, wxEXPAND | wxALL, 2 );
    m_rightSizer->GetItem( result )->SetProportion( 2 );

    m_picture = nullptr;

    if( aWithMap )
    {
        wxStaticBoxSizer* map = box( m_right, m_rightSizer, _( "Map" ) );
        m_picture = new ANALYSIS_MAP_PANEL( map->GetStaticBox() );
        map->Add( m_picture, 1, wxEXPAND | wxALL, 2 );
        m_rightSizer->GetItem( map )->SetProportion( 3 );
    }

    columns->Add( m_left, 0, wxEXPAND | wxALL, 5 );
    columns->Add( m_right, 1, wxEXPAND | wxALL, 5 );
    outer->Add( columns, 1, wxEXPAND );

    wxBoxSizer* buttons = new wxBoxSizer( wxHORIZONTAL );
    buttons->AddStretchSpacer();
    m_runButton = new wxButton( this, wxID_ANY, _( "Run" ) );
    wxButton* close = new wxButton( this, wxID_CANCEL, _( "Close" ) );
    buttons->Add( m_runButton, 0, wxALL, 5 );
    buttons->Add( close, 0, wxALL, 5 );
    outer->Add( buttons, 0, wxEXPAND | wxALL, 3 );
    SetSizer( outer );

    m_runButton->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { run(); } );
    close->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { Close(); } );
    Bind( wxEVT_CLOSE_WINDOW, &DIALOG_BOARD_ANALYSIS::onClose, this );
    Bind( wxEVT_TIMER, &DIALOG_BOARD_ANALYSIS::onPoll, this );
    SetEscapeId( wxID_CANCEL );
}


DIALOG_BOARD_ANALYSIS::~DIALOG_BOARD_ANALYSIS()
{
    m_poll.Stop();

    if( m_job.valid() )
        m_job.wait();

    if( m_overlayInView && m_frame && m_frame->GetCanvas() )
    {
        m_frame->GetCanvas()->GetView()->Remove( &m_overlay );
        m_frame->GetCanvas()->Refresh();
    }
}


void DIALOG_BOARD_ANALYSIS::onClose( wxCloseEvent& aEvent )
{
    if( m_overlayInView )
    {
        m_frame->GetCanvas()->GetView()->Remove( &m_overlay );
        m_overlayInView = false;
        m_frame->GetCanvas()->Refresh();
    }

    // a running solve finishes on its own thread; the destructor waits for it
    Hide();
    Destroy();
}


wxStaticBoxSizer* DIALOG_BOARD_ANALYSIS::box( wxWindow* aParent, wxSizer* aInto, const wxString& aTitle )
{
    wxStaticBoxSizer* b = new wxStaticBoxSizer( wxVERTICAL, aParent, aTitle );
    aInto->Add( b, 0, wxEXPAND | wxBOTTOM, 6 );
    return b;
}


wxTextCtrl* DIALOG_BOARD_ANALYSIS::textRow( wxWindow* aParent, wxSizer* aBox, const wxString& aLabel,
                                            const wxString& aValue, const wxString& aHint )
{
    wxStaticBoxSizer* sb = static_cast<wxStaticBoxSizer*>( aBox );
    wxWindow*         p = sb->GetStaticBox();
    wxBoxSizer*       row = new wxBoxSizer( wxHORIZONTAL );
    wxStaticText*     label = new wxStaticText( p, wxID_ANY, aLabel );
    label->SetMinSize( wxSize( FromDIP( 160 ), -1 ) );
    wxTextCtrl* ctrl = new wxTextCtrl( p, wxID_ANY, aValue );

    if( !aHint.IsEmpty() )
        ctrl->SetHint( aHint );

    row->Add( label, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    row->Add( ctrl, 1, wxEXPAND );
    sb->Add( row, 0, wxEXPAND | wxALL, 3 );
    (void) aParent;
    return ctrl;
}


wxChoice* DIALOG_BOARD_ANALYSIS::choiceRow( wxWindow* aParent, wxSizer* aBox, const wxString& aLabel )
{
    wxStaticBoxSizer* sb = static_cast<wxStaticBoxSizer*>( aBox );
    wxWindow*         p = sb->GetStaticBox();
    wxBoxSizer*       row = new wxBoxSizer( wxHORIZONTAL );
    wxStaticText*     label = new wxStaticText( p, wxID_ANY, aLabel );
    label->SetMinSize( wxSize( FromDIP( 160 ), -1 ) );
    wxChoice* ctrl = new wxChoice( p, wxID_ANY );
    row->Add( label, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    row->Add( ctrl, 1, wxEXPAND );
    sb->Add( row, 0, wxEXPAND | wxALL, 3 );
    (void) aParent;
    return ctrl;
}


wxListCtrl* DIALOG_BOARD_ANALYSIS::list( wxWindow* aParent, wxSizer* aInto, const wxString& aTitle,
                                         const std::vector<wxString>& aCols, int aHeight )
{
    wxStaticBoxSizer* b = box( aParent, aInto, aTitle );
    wxListCtrl*       l = new wxListCtrl( b->GetStaticBox(), wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( aHeight ) ),
                                          wxLC_REPORT | wxLC_SINGLE_SEL );

    for( size_t i = 0; i < aCols.size(); i++ )
        l->InsertColumn( (long) i, aCols[i], wxLIST_FORMAT_LEFT, FromDIP( i == 0 ? 150 : i == 1 ? 120 : 95 ) );

    b->Add( l, 1, wxEXPAND | wxALL, 2 );
    aInto->GetItem( b )->SetProportion( 1 );
    return l;
}


void DIALOG_BOARD_ANALYSIS::note( wxWindow* aParent, wxSizer* aInto, const wxString& aText )
{
    wxStaticText* t = new wxStaticText( aParent, wxID_ANY, aText );
    t->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    t->Wrap( FromDIP( 320 ) );
    aInto->Add( t, 0, wxEXPAND | wxALL, 4 );
}


wxString DIALOG_BOARD_ANALYSIS::esc( const std::string& aText )
{
    wxString s = wxString::FromUTF8( aText );
    s.Replace( wxS( "&" ), wxS( "&amp;" ) );
    s.Replace( wxS( "<" ), wxS( "&lt;" ) );
    s.Replace( wxS( ">" ), wxS( "&gt;" ) );
    return s;
}


double DIALOG_BOARD_ANALYSIS::numOf( wxTextCtrl* aCtrl, double aDefault )
{
    double v;
    wxString t = aCtrl->GetValue().Strip( wxString::both );
    t.Replace( wxS( "," ), wxS( "." ) );

    if( t.IsEmpty() || !t.ToCDouble( &v ) || !std::isfinite( v ) )
        return aDefault;

    return v;
}


wxString DIALOG_BOARD_ANALYSIS::findingsHtml( const std::vector<FINDING>& aFindings,
                                              const std::vector<std::string>& aNotes )
{
    wxString html;

    for( const FINDING& f : aFindings )
    {
        wxString colour = f.level == "error" ? wxS( "#cc3333" ) : f.level == "warning" ? wxS( "#b7791f" ) : wxString();
        html << ( colour.IsEmpty() ? wxString( wxS( "<div>" ) ) : wxS( "<div><font color='" ) + colour + wxS( "'>" ) )
             << esc( f.text ) << ( colour.IsEmpty() ? wxS( "</div>" ) : wxS( "</font></div>" ) );
    }

    for( const std::string& n : aNotes )
        html << wxS( "<div><font color='#888888'>" ) << esc( n ) << wxS( "</font></div>" );

    return html;
}


void DIALOG_BOARD_ANALYSIS::setSummary( const wxString& aHtml )
{
    m_summary->SetPage( wxS( "<html><body>" ) + aHtml + wxS( "</body></html>" ) );
}


void DIALOG_BOARD_ANALYSIS::run()
{
    if( m_running )
        return;

    wxString              error;
    std::function<void()> job = prepareRun( error );

    if( !job )
    {
        setSummary( wxS( "<font color='#cc3333'>" ) + esc( error.ToStdString() ) + wxS( "</font>" ) );
        return;
    }

    setSummary( _( "Solving…" ) );
    m_runButton->Disable();
    m_running = true;
    m_jobError.clear();

    m_job = std::async( std::launch::async,
                        [this, job]()
                        {
                            try
                            {
                                job();
                            }
                            catch( const ANALYSIS_ERROR& e )
                            {
                                m_jobError = wxString::FromUTF8( e.what() );
                            }
                            catch( const std::exception& e )
                            {
                                m_jobError = wxString::FromUTF8( e.what() );
                            }

                            m_running = false;
                        } );

    m_poll.Start( 100 );
}


void DIALOG_BOARD_ANALYSIS::onPoll( wxTimerEvent& )
{
    if( m_running )
        return;

    m_poll.Stop();

    if( m_job.valid() )
        m_job.get();

    m_runButton->Enable();

    if( !m_jobError.IsEmpty() )
    {
        setSummary( wxS( "<font color='#cc3333'>" ) + esc( m_jobError.ToStdString() ) + wxS( "</font>" ) );
        setOverlay( nullptr, 0, 1, wxEmptyString, {}, {} );
        return;
    }

    showResult();
}


void DIALOG_BOARD_ANALYSIS::refreshCanvas()
{
    KIGFX::VIEW* view = m_frame->GetCanvas()->GetView();

    if( m_overlayInView )
        view->Update( &m_overlay );

    m_frame->GetCanvas()->Refresh();
}


void DIALOG_BOARD_ANALYSIS::setOverlay( const LAYER_MAP* aMap, double aLo, double aHi, const wxString& aUnit,
                                        std::vector<ANALYSIS_OVERLAY::STROKE> aStrokes,
                                        std::vector<ANALYSIS_OVERLAY::MARK> aMarks )
{
    KIGFX::VIEW* view = m_frame->GetCanvas()->GetView();
    if( aMap && m_showOnBoard->GetValue() )
    {
        m_overlay.Set( *aMap, aLo, aHi, aStrokes, aMarks );

        if( !m_overlayInView )
        {
            view->Add( &m_overlay );
            m_overlayInView = true;
        }
    }
    else
    {
        m_overlay.Clear();

        if( m_overlayInView )
        {
            view->Remove( &m_overlay );
            m_overlayInView = false;
        }
    }

    wxString title = aMap ? wxString::FromUTF8( aMap->layer ) : wxString();

    if( m_picture )
        m_picture->Set( aMap, aLo, aHi, title, aUnit, m_outline, aStrokes, aMarks );

    refreshCanvas();
}


void DIALOG_BOARD_ANALYSIS::setPins( std::vector<ANALYSIS_OVERLAY::PIN> aPins )
{
    KIGFX::VIEW* view = m_frame->GetCanvas()->GetView();

    m_overlay.Clear();

    if( m_showOnBoard->GetValue() && !aPins.empty() )
    {
        m_overlay.SetPins( std::move( aPins ) );

        // re-added so the view indexes the new extent
        if( m_overlayInView )
            view->Remove( &m_overlay );

        view->Add( &m_overlay );
        m_overlayInView = true;
    }
    else if( m_overlayInView )
    {
        view->Remove( &m_overlay );
        m_overlayInView = false;
    }

    refreshCanvas();
}


void DIALOG_BOARD_ANALYSIS::focusOn( double x, double y )
{
    m_frame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( x ), pcbIUScale.mmToIU( y ) ) );
    m_overlay.SetSelected( true, x, y );

    if( !m_overlayInView && m_showOnBoard->GetValue() )
    {
        m_frame->GetCanvas()->GetView()->Add( &m_overlay );
        m_overlayInView = true;
    }

    refreshCanvas();
}


// ---------------------------------------------------------------- Power Integrity

DIALOG_POWER_INTEGRITY::DIALOG_POWER_INTEGRITY( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Power Integrity" ) )
{
    wxStaticBoxSizer* supply = box( m_left, m_leftSizer, _( "Supply" ) );
    m_net = choiceRow( m_left, supply, _( "Net:" ) );
    m_source = textRow( m_left, supply, _( "Source:" ), s_pi.source, _( "found: the regulator output, e.g. U2.5" ) );

    wxStaticBoxSizer* load = box( m_left, m_leftSizer, _( "Load" ) );
    m_current = textRow( m_left, load, _( "Total current (A):" ), wxString::FromUTF8( Num( s_pi.current ) ) );
    m_loads = textRow( m_left, load, _( "Per part or pin:" ), s_pi.loads, _( "optional: U1=0.25, U3.7=50mA" ) );

    wxStaticBoxSizer* limits = box( m_left, m_leftSizer, _( "Limits" ) );
    m_maxPct = textRow( m_left, limits, _( "Drop allowed (%):" ), wxString::FromUTF8( Num( s_pi.maxPct ) ) );
    m_rise = textRow( m_left, limits, _( "Temperature rise (K):" ), wxString::FromUTF8( Num( s_pi.rise ) ) );
    m_cell = textRow( m_left, limits, _( "Cell (mm, 0 auto):" ), wxString::FromUTF8( Num( s_pi.cell ) ) );

    wxStaticBoxSizer* map = box( m_left, m_leftSizer, _( "Map" ) );
    m_what = choiceRow( m_left, map, _( "Show:" ) );
    m_what->Append( _( "Voltage drop" ) );
    m_what->Append( _( "Current density" ) );
    m_what->SetSelection( s_pi.what );
    m_layer = choiceRow( m_left, map, _( "Layer:" ) );
    m_layer->Append( _( "(after a run)" ) );
    m_layer->SetSelection( 0 );
    m_showOnBoard = new wxCheckBox( map->GetStaticBox(), wxID_ANY, _( "Show the map on the board" ) );
    m_showOnBoard->SetValue( s_pi.show );
    map->Add( m_showOnBoard, 0, wxALL, 4 );

    note( m_left, m_leftSizer,
          _( "The net's copper on every layer (pours, tracks, pads and via barrels, at the stackup's copper thickness) "
             "is solved as a resistor network: the source holds the voltage and each load pin draws its share of the "
             "current. Tracks and vias are held to IPC-2221 for the temperature rise. Fill the zones first." ) );

    m_loadList = list( m_right, m_rightSizer, _( "Loads" ), { _( "Pad" ), _( "Current" ), _( "Voltage" ), _( "Drop" ), _( "Drop %" ) }, 120 );
    m_copperList = list( m_right, m_rightSizer, _( "Tracks and vias" ),
                         { _( "Copper" ), _( "Where" ), _( "Current" ), _( "IPC-2221 limit" ), wxString() }, 110 );

    m_loadList->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& e )
                      { if( e.GetIndex() < (long) m_loadAt.size() ) focusOn( m_loadAt[e.GetIndex()].x, m_loadAt[e.GetIndex()].y ); } );
    m_copperList->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& e )
                        { if( e.GetIndex() < (long) m_copperAt.size() ) focusOn( m_copperAt[e.GetIndex()].x, m_copperAt[e.GetIndex()].y ); } );
    m_what->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { s_pi.what = m_what->GetSelection(); restyle(); } );
    m_layer->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { restyle(); } );
    m_showOnBoard->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_pi.show = m_showOnBoard->GetValue(); restyle(); } );

    // the supply nets with copper first, then every other net
    std::unique_ptr<PHYSICS> phys = ReadBoard( aFrame->GetBoard() );
    std::vector<std::string> supplies = SupplyNets( *phys );
    std::set<std::string>    rest;

    for( const PHYS_PAD& p : phys->pads )
    {
        if( !p.net.empty() && std::find( supplies.begin(), supplies.end(), p.net ) == supplies.end()
            && p.net.rfind( "unconnected-", 0 ) != 0 && p.net.find( "/unconnected-" ) == std::string::npos )
            rest.insert( p.net );
    }

    for( const std::string& n : supplies )
        m_net->Append( wxString::FromUTF8( n ) );

    for( const std::string& n : rest )
        m_net->Append( wxString::FromUTF8( n ) );

    int pick = s_pi.net.IsEmpty() ? wxNOT_FOUND : m_net->FindString( s_pi.net );
    m_net->SetSelection( pick != wxNOT_FOUND ? pick : ( m_net->GetCount() ? 0 : wxNOT_FOUND ) );

    setSummary( supplies.empty() ? _( "No supply net with copper was found by name (3V3, +5V, VBUS …): choose the net." )
                                 : _( "Choose the supply net and run." ) );
    finishDialogSettings();
    SetSize( FromDIP( wxSize( 1060, 780 ) ) );
}


std::function<void()> DIALOG_POWER_INTEGRITY::prepareRun( wxString& aError )
{
    if( m_net->GetSelection() == wxNOT_FOUND )
    {
        aError = _( "Choose the supply net." );
        return {};
    }

    s_pi.net = m_net->GetStringSelection();
    s_pi.source = m_source->GetValue();
    s_pi.loads = m_loads->GetValue();
    s_pi.current = numOf( m_current, 1 );
    s_pi.maxPct = numOf( m_maxPct, 3 );
    s_pi.rise = numOf( m_rise, 10 );
    s_pi.cell = numOf( m_cell, 0 );

    m_options = IR_OPTIONS();
    m_options.net = s_pi.net.ToStdString();

    wxString src = s_pi.source;
    src.Replace( wxS( "," ), wxS( " " ) );

    for( const wxString& s : wxSplit( src, ' ' ) )
    {
        if( !s.Strip( wxString::both ).IsEmpty() )
            m_options.source.push_back( s.Strip( wxString::both ).ToStdString() );
    }

    m_options.current = s_pi.current > 0 ? s_pi.current : -1;
    m_options.loads = parseValues( s_pi.loads, "A" );

    for( auto& l : m_options.loads )
        std::replace( l.first.begin(), l.first.end(), ':', '.' );

    m_options.maxDropPct = s_pi.maxPct > 0 ? s_pi.maxPct : 3;
    m_options.riseC = s_pi.rise > 0 ? s_pi.rise : 10;
    m_options.cell = s_pi.cell > 0 ? s_pi.cell : -1;

    // the board is read here, on the main thread; the solve works on that snapshot only
    m_phys = ReadBoard( m_frame->GetBoard() );
    m_outline = m_phys->outline;
    m_res.reset();

    return [this]()
    {
        m_res = std::make_unique<IR_RESULT>( IrDrop( *m_phys, m_options ) );
    };
}


void DIALOG_POWER_INTEGRITY::showResult()
{
    if( !m_res )
        return;

    const IR_RESULT& r = *m_res;
    wxString         html;
    html << wxS( "<b><font color='" ) << ( r.ok ? wxS( "#2a8a3a" ) : wxS( "#cc3333" ) ) << wxS( "'>" )
         << ( r.ok ? _( "Within limits" ) : _( "Needs work" ) ) << wxS( "</font></b>" );

    for( const std::string& t : IrSummary( r ) )
        html << wxS( "<div>" ) << esc( t ) << wxS( "</div>" );

    for( const std::string& t : r.assumed )
        html << wxS( "<div><font color='#888888'>" ) << _( "Assumed:" ) << wxS( " " ) << esc( t ) << wxS( "</font></div>" );

    html << wxS( "<div><font color='#888888'>" )
         << wxString::Format( _( "Solved on %s mm cells, %d unknowns, %d iterations; copper %s µΩ·cm." ),
                              wxString::FromUTF8( Num( r.cellMm ) ), r.unknowns, r.iterations,
                              wxString::FromUTF8( Num( r.resistivity * 1e8, 3 ) ) )
         << wxS( "</font></div><br>" );
    html << findingsHtml( r.findings, r.notes );
    setSummary( html );

    // the loads, worst first
    std::vector<IR_LOAD> loads = r.loads;
    std::stable_sort( loads.begin(), loads.end(), []( const IR_LOAD& a, const IR_LOAD& b )
                      { return ( std::isfinite( b.dropMv ) ? b.dropMv : -1 ) < ( std::isfinite( a.dropMv ) ? a.dropMv : -1 ); } );
    m_loadList->DeleteAllItems();
    m_loadAt.clear();

    for( const IR_LOAD& l : loads )
    {
        long i = m_loadList->InsertItem( m_loadList->GetItemCount(), wxString::FromUTF8( l.pad ) );
        bool joined = std::isfinite( l.dropMv );
        m_loadList->SetItem( i, 1, wxString::FromUTF8( Num( l.amps ) + " A" ) );
        m_loadList->SetItem( i, 2, joined ? wxString::FromUTF8( Num( l.volts, 4 ) + " V" ) : _( "not joined" ) );
        m_loadList->SetItem( i, 3, joined ? wxString::FromUTF8( Num( l.dropMv, 2 ) + " mV" ) : wxString() );
        m_loadList->SetItem( i, 4, joined ? wxString::FromUTF8( Num( l.dropPct, 2 ) ) : wxString() );
        m_loadAt.push_back( l.at );
    }

    m_copperList->DeleteAllItems();
    m_copperAt.clear();

    for( size_t k = 0; k < r.tracks.size() && k < 15; k++ )
    {
        const IR_TRACK& t = r.tracks[k];
        long i = m_copperList->InsertItem( m_copperList->GetItemCount(), wxString::FromUTF8( Num( t.width ) + " mm track, " + t.layer ) );
        m_copperList->SetItem( i, 1, wxString::FromUTF8( "(" + Num( t.at.x, 2 ) + ", " + Num( t.at.y, 2 ) + ")" ) );
        m_copperList->SetItem( i, 2, wxString::FromUTF8( Num( t.amps ) + " A" ) );
        m_copperList->SetItem( i, 3, wxString::FromUTF8( Num( t.limitA ) + " A" ) );
        m_copperList->SetItem( i, 4, t.over ? _( "Over" ) : wxString() );
        m_copperAt.push_back( t.at );
    }

    for( size_t k = 0; k < r.vias.size() && k < 15; k++ )
    {
        const IR_VIA& v = r.vias[k];
        long i = m_copperList->InsertItem( m_copperList->GetItemCount(), wxString::FromUTF8( Num( v.drill ) + " mm via" ) );
        m_copperList->SetItem( i, 1, wxString::FromUTF8( "(" + Num( v.at.x, 2 ) + ", " + Num( v.at.y, 2 ) + ")" ) );
        m_copperList->SetItem( i, 2, wxString::FromUTF8( Num( v.amps ) + " A" ) );
        m_copperList->SetItem( i, 3, wxString::FromUTF8( Num( v.limitA ) + " A" ) );
        m_copperList->SetItem( i, 4, v.over ? _( "Over" ) : wxString() );
        m_copperAt.push_back( v.at );
    }

    // the layers with a map, the best one picked unless the person chose one that is still there
    wxString keep = m_layer->GetSelection() != wxNOT_FOUND ? m_layer->GetStringSelection() : wxString();
    m_layer->Clear();

    for( const LAYER_MAP& mp : r.drop )
        m_layer->Append( wxString::FromUTF8( mp.layer ) );

    int pick = m_layer->FindString( keep );
    m_layer->SetSelection( pick != wxNOT_FOUND ? pick : std::max( 0, m_layer->FindString( wxString::FromUTF8( IrBestLayer( r ) ) ) ) );
    restyle();
}


void DIALOG_POWER_INTEGRITY::restyle()
{
    if( !m_res || m_layer->GetSelection() == wxNOT_FOUND )
    {
        setOverlay( nullptr, 0, 1, wxEmptyString, {}, {} );
        return;
    }

    const IR_RESULT& r = *m_res;
    const bool       density = m_what->GetSelection() == 1;
    std::string      layer = m_layer->GetStringSelection().ToStdString();
    double           lo, hi;
    IrRange( r, density, lo, hi );

    const std::vector<LAYER_MAP>& maps = density ? r.density : r.drop;
    const LAYER_MAP*              mp = nullptr;

    for( const LAYER_MAP& m : maps )
    {
        if( m.layer == layer )
            mp = &m;
    }

    std::vector<ANALYSIS_OVERLAY::STROKE> strokes;

    for( const IR_SEGMENT& sg : r.segments )
    {
        if( sg.layer == layer )
            strokes.push_back( { sg.x1, sg.y1, sg.x2, sg.y2, sg.w, density ? sg.j : ( sg.mv1 + sg.mv2 ) / 2 } );
    }

    std::vector<ANALYSIS_OVERLAY::MARK> marks;

    for( const IR_LOAD& l : r.loads )
        marks.push_back( { l.at.x, l.at.y, !std::isfinite( l.dropMv ) } );

    setOverlay( mp, lo, hi, density ? wxString( wxS( "A/mm²" ) ) : wxString( wxS( "mV" ) ), strokes, marks );
}


// ---------------------------------------------------------------- Thermal Map

DIALOG_THERMAL_MAP::DIALOG_THERMAL_MAP( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Thermal Map" ) )
{
    std::unique_ptr<PHYSICS> phys = ReadBoard( aFrame->GetBoard() );
    std::vector<std::string> supplies = SupplyNets( *phys );
    wxString                 railHint;

    for( size_t i = 0; i < supplies.size() && i < 3; i++ )
        railHint << ( i ? wxS( ", " ) : wxString() ) << wxString::FromUTF8( supplies[i] ) << wxS( "=0.5" );

    railHint << ( railHint.IsEmpty() ? wxString( wxS( "+3V3=0.5, VBUS=1.2" ) ) : wxString() ) << _( " (A)" );

    wxStaticBoxSizer* heat = box( m_left, m_leftSizer, _( "Heat" ) );
    m_powers = textRow( m_left, heat, _( "Part power:" ), s_th.powers, _( "U1=0.8, U3=250mW (else the Power field)" ) );
    m_rails = textRow( m_left, heat, _( "Rail current:" ), s_th.rails, railHint );
    m_couple = new wxCheckBox( heat->GetStaticBox(), wxID_ANY, _( "Couple with the DC drop" ) );
    m_couple->SetToolTip( _( "Solve the rails' copper loss and temperature together: hot copper has more resistance." ) );
    m_couple->SetValue( s_th.couple );
    heat->Add( m_couple, 0, wxALL, 4 );

    wxStaticBoxSizer* air = box( m_left, m_leftSizer, _( "Air" ) );
    m_ambient = textRow( m_left, air, _( "Ambient (°C):" ), wxString::FromUTF8( Num( s_th.ambient ) ) );
    m_airflow = textRow( m_left, air, _( "Airflow (m/s, 0 still):" ), wxString::FromUTF8( Num( s_th.airflow ) ) );

    wxStaticBoxSizer* limits = box( m_left, m_leftSizer, _( "Limits" ) );
    m_boardMax = textRow( m_left, limits, _( "Board under (°C):" ), wxString::FromUTF8( Num( s_th.boardMax ) ) );
    m_limits = textRow( m_left, limits, _( "Part limits:" ), s_th.limits, _( "U1=105 (else the Max Temp field)" ) );

    wxStaticBoxSizer* map = box( m_left, m_leftSizer, _( "Map" ) );
    m_layer = choiceRow( m_left, map, _( "Layer:" ) );
    m_layer->Append( _( "(after a run)" ) );
    m_layer->SetSelection( 0 );
    m_cell = textRow( m_left, map, _( "Cell (mm, 0 auto):" ), wxString::FromUTF8( Num( s_th.cell ) ) );
    m_showOnBoard = new wxCheckBox( map->GetStaticBox(), wxID_ANY, _( "Show the map on the board" ) );
    m_showOnBoard->SetValue( s_th.show );
    map->Add( m_showOnBoard, 0, wxALL, 4 );

    note( m_left, m_leftSizer,
          _( "The board is solved for its steady temperature over every copper layer of its stackup: each net's pours, "
             "pads, tracks and via barrels spread the heat, the laminate joins the layers, and both faces lose it to the "
             "air by convection and radiation. The parts' power goes in under their pads (a part's Power field, the value "
             "given here, or a linear regulator's (Vin - Vout) I); each rail's copper heats as I²R from the DC drop "
             "solve, and its resistance follows the temperature it reaches. A part is held to its Max Temp field (else "
             "85 °C for a chip, 125 °C for a passive). Fill the zones first." ) );

    m_partList = list( m_right, m_rightSizer, _( "Parts" ),
                       { _( "Part" ), _( "Power" ), _( "From" ), _( "Board" ), _( "Junction" ), _( "Limit" ), _( "Margin" ), wxString() }, 120 );
    m_spotList = list( m_right, m_rightSizer, _( "Hotspots" ),
                       { _( "Temperature" ), _( "Where" ), _( "Layer" ), _( "Near" ), _( "Copper heat" ) }, 80 );
    m_railList = list( m_right, m_rightSizer, _( "Rails" ),
                       { _( "Rail" ), _( "Current" ), _( "Drop cold" ), _( "Drop hot" ), _( "Copper loss" ), _( "Hottest copper" ) }, 60 );

    m_partList->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& e )
                      { if( m_res && e.GetIndex() < (long) m_res->parts.size() ) focusOn( m_res->parts[e.GetIndex()].at.x, m_res->parts[e.GetIndex()].at.y ); } );
    m_spotList->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& e )
                      { if( m_res && e.GetIndex() < (long) m_res->hotspots.size() ) focusOn( m_res->hotspots[e.GetIndex()].at.x, m_res->hotspots[e.GetIndex()].at.y ); } );
    m_layer->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { restyle(); } );
    m_showOnBoard->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_th.show = m_showOnBoard->GetValue(); restyle(); } );

    setSummary( _( "Give the parts' power (or a Power field on them) and the rails' current, and run." ) );
    finishDialogSettings();
    SetSize( FromDIP( wxSize( 1060, 800 ) ) );
}


std::function<void()> DIALOG_THERMAL_MAP::prepareRun( wxString& aError )
{
    s_th.powers = m_powers->GetValue();
    s_th.rails = m_rails->GetValue();
    s_th.limits = m_limits->GetValue();
    s_th.couple = m_couple->GetValue();
    s_th.ambient = numOf( m_ambient, 25 );
    s_th.airflow = numOf( m_airflow, 0 );
    s_th.boardMax = numOf( m_boardMax, 105 );
    s_th.cell = numOf( m_cell, 0 );

    m_options = THERMAL_OPTIONS();
    m_options.powers = parseValues( s_th.powers, "W" );
    m_options.limits = parseValues( s_th.limits, "C" );
    m_options.couple = s_th.couple;
    m_options.ambientC = s_th.ambient;
    m_options.airflowMs = s_th.airflow > 0 ? s_th.airflow : 0;
    m_options.boardMaxC = s_th.boardMax > 0 ? s_th.boardMax : 105;
    m_options.cell = s_th.cell > 0 ? s_th.cell : -1;

    for( const auto& [net, amps] : parseValues( s_th.rails, "A" ) )
    {
        THERMAL_RAIL rail;
        rail.net = net;
        rail.current = amps;
        m_options.rails.push_back( rail );
    }

    (void) aError;
    m_phys = ReadBoard( m_frame->GetBoard() );
    m_outline = m_phys->outline;
    m_res.reset();

    return [this]()
    {
        m_res = std::make_unique<THERMAL_RESULT>( ThermalMap( *m_phys, m_options ) );
    };
}


void DIALOG_THERMAL_MAP::showResult()
{
    if( !m_res )
        return;

    const THERMAL_RESULT& r = *m_res;
    wxString              html;
    html << wxS( "<b><font color='" ) << ( r.ok ? wxS( "#2a8a3a" ) : wxS( "#cc3333" ) ) << wxS( "'>" )
         << ( r.ok ? _( "Within limits" ) : _( "Too hot" ) ) << wxS( "</font></b>" );

    for( const std::string& t : ThermalSummary( r ) )
        html << wxS( "<div>" ) << esc( t ) << wxS( "</div>" );

    for( const std::string& t : r.assumed )
        html << wxS( "<div><font color='#888888'>" ) << _( "Assumed:" ) << wxS( " " ) << esc( t ) << wxS( "</font></div>" );

    html << wxS( "<div><font color='#888888'>" )
         << wxString::Format( _( "Solved on %s mm cells over %d copper layers, %d unknowns; %d round(s) with the DC drop%s. Stackup: %s." ),
                              wxString::FromUTF8( Num( r.cellMm ) ), (int) r.maps.size(), r.unknowns, r.couplingIterations,
                              r.settled ? wxString() : _( " (not settled)" ), wxString::FromUTF8( r.stackup ) )
         << wxS( "</font></div><br>" );
    html << findingsHtml( r.findings, r.notes );
    setSummary( html );

    static const std::map<std::string, wxString> from = { { "given", _( "Given" ) },
                                                          { "field", _( "Power field" ) },
                                                          { "regulator", _( "Regulator (Vin - Vout) I" ) },
                                                          { "none", wxString() } };
    m_partList->DeleteAllItems();

    for( const THERMAL_PART& p : r.parts )
    {
        long i = m_partList->InsertItem( m_partList->GetItemCount(), wxString::FromUTF8( p.ref ) );
        m_partList->SetItem( i, 1, p.watts > 0 ? wxString::FromUTF8( Num( p.watts * 1000, 0 ) + " mW" ) : wxString() );
        m_partList->SetItem( i, 2, from.count( p.powerFrom ) ? from.at( p.powerFrom ) : wxString() );
        m_partList->SetItem( i, 3, wxString::FromUTF8( Num( p.boardC, 1 ) + " °C" ) );
        m_partList->SetItem( i, 4, std::isfinite( p.junctionC ) ? wxString::FromUTF8( Num( p.junctionC, 1 ) + " °C" ) : wxString() );
        m_partList->SetItem( i, 5, wxString::FromUTF8( Num( p.maxC, 0 ) + " °C" ) );
        m_partList->SetItem( i, 6, wxString::FromUTF8( Num( p.marginC, 1 ) + " K" ) );
        m_partList->SetItem( i, 7, p.over ? _( "Over" ) : p.marginC < 10 ? _( "Close" ) : wxString() );
    }

    m_spotList->DeleteAllItems();

    for( const THERMAL_HOTSPOT& s : r.hotspots )
    {
        long i = m_spotList->InsertItem( m_spotList->GetItemCount(), wxString::FromUTF8( Num( s.c, 1 ) + " °C" ) );
        m_spotList->SetItem( i, 1, wxString::FromUTF8( "(" + Num( s.at.x, 2 ) + ", " + Num( s.at.y, 2 ) + ")" ) );
        m_spotList->SetItem( i, 2, wxString::FromUTF8( s.layer ) );
        m_spotList->SetItem( i, 3, wxString::FromUTF8( s.nearRef ) );
        m_spotList->SetItem( i, 4, std::isfinite( s.copperW ) ? wxString::FromUTF8( Num( s.copperW * 1000, 1 ) + " mW" ) : wxString() );
    }

    m_railList->DeleteAllItems();

    for( const THERMAL_RAIL_OUT& rl : r.rails )
    {
        long i = m_railList->InsertItem( m_railList->GetItemCount(), wxString::FromUTF8( rl.net ) );
        m_railList->SetItem( i, 1, wxString::FromUTF8( Num( rl.currentA ) + " A" ) );
        m_railList->SetItem( i, 2, wxString::FromUTF8( Num( rl.dropMvCold, 2 ) + " mV" ) );
        m_railList->SetItem( i, 3, wxString::FromUTF8( Num( rl.dropMv, 2 ) + " mV" ) );
        m_railList->SetItem( i, 4, wxString::FromUTF8( Num( rl.powerMw, 1 ) + " mW" ) );
        m_railList->SetItem( i, 5, wxString::FromUTF8( Num( rl.copperMaxC, 1 ) + " °C" ) );
    }

    wxString keep = m_layer->GetSelection() != wxNOT_FOUND ? m_layer->GetStringSelection() : wxString();
    m_layer->Clear();

    for( const LAYER_MAP& mp : r.maps )
        m_layer->Append( wxString::FromUTF8( mp.layer ) );

    int pick = m_layer->FindString( keep );
    m_layer->SetSelection( pick != wxNOT_FOUND ? pick : std::max( 0, m_layer->FindString( wxString::FromUTF8( r.maxLayer ) ) ) );
    restyle();
}


void DIALOG_THERMAL_MAP::restyle()
{
    if( !m_res || m_layer->GetSelection() == wxNOT_FOUND )
    {
        setOverlay( nullptr, 0, 1, wxEmptyString, {}, {} );
        return;
    }

    const THERMAL_RESULT& r = *m_res;
    std::string           layer = m_layer->GetStringSelection().ToStdString();
    const LAYER_MAP*      mp = nullptr;

    for( const LAYER_MAP& m : r.maps )
    {
        if( m.layer == layer )
            mp = &m;
    }

    std::vector<ANALYSIS_OVERLAY::MARK> marks;

    for( const THERMAL_PART& p : r.parts )
    {
        if( p.watts > 0 || p.over )
            marks.push_back( { p.at.x, p.at.y, p.over } );
    }

    setOverlay( mp, r.ambientC, std::max( r.maxC, r.ambientC + 0.1 ), wxS( "°C" ), {}, marks );
}


// ---------------------------------------------------------------- Signal Integrity

namespace
{
struct SI_SAVED
{
    int      scope = 0;
    wxString nets;
    double   rate = 0, stub = 0, margin = 3, reach = 5.08;
    bool     show = true;
} s_si;


KIGFX::COLOR4D levelColour( const std::string& aLevel, double aAlpha )
{
    // the web editor's LEVEL_RGB
    if( aLevel == "error" )
        return KIGFX::COLOR4D( 230 / 255.0, 60 / 255.0, 60 / 255.0, aAlpha );

    if( aLevel == "warning" )
        return KIGFX::COLOR4D( 245 / 255.0, 180 / 255.0, 40 / 255.0, aAlpha );

    return KIGFX::COLOR4D( 90 / 255.0, 160 / 255.0, 240 / 255.0, aAlpha );
}


wxString mmText( double v, int aDecimals = 2 )
{
    return wxString::FromUTF8( Num( v, aDecimals ) + " mm" );
}


wxString whereText( const PT& p )
{
    return wxString::FromUTF8( "(" + Num( p.x, 2 ) + ", " + Num( p.y, 2 ) + ")" );
}
} // namespace


DIALOG_SIGNAL_INTEGRITY::DIALOG_SIGNAL_INTEGRITY( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Signal Integrity" ), false )
{
    wxStaticBoxSizer* nets = box( m_left, m_leftSizer, _( "Nets" ) );
    m_scope = new wxChoice( nets->GetStaticBox(), wxID_ANY );
    m_scope->Append( _( "Fast nets (found by name and interface)" ) );
    m_scope->Append( _( "Every signal net" ) );
    m_scope->SetSelection( s_si.scope );
    nets->Add( m_scope, 0, wxEXPAND | wxALL, 3 );
    m_nets = new wxTextCtrl( nets->GetStaticBox(), wxID_ANY, s_si.nets );
    m_nets->SetHint( _( "or only these, e.g. USB_DP, USB_DN" ) );
    nets->Add( m_nets, 0, wxEXPAND | wxALL, 3 );

    wxStaticBoxSizer* limits = box( m_left, m_leftSizer, _( "Limits" ) );
    m_rate = textRow( m_left, limits, _( "Line rate (Gb/s):" ), wxString::FromUTF8( Num( s_si.rate ) ) );
    m_stub = textRow( m_left, limits, _( "Longest stub (mm):" ), wxString::FromUTF8( Num( s_si.stub ) ) );
    m_margin = textRow( m_left, limits, _( "Plane margin (h):" ), wxString::FromUTF8( Num( s_si.margin, 2 ) ) );
    m_reach = textRow( m_left, limits, _( "Return via within (mm):" ), wxString::FromUTF8( Num( s_si.reach ) ) );

    m_showOnBoard = new wxCheckBox( m_left, wxID_ANY, _( "Show markers on the board" ) );
    m_showOnBoard->SetValue( s_si.show );
    m_leftSizer->Add( m_showOnBoard, 0, wxALL, 6 );

    note( m_left, m_leftSizer,
          _( "Every track of the checked nets is walked over the copper of the layers above and below it, through the "
             "board's stackup: the reference plane should be on the next layer, solid for three dielectric heights "
             "either side, and not change net under the track. An antenna and its keep-out need no plane, so tracks "
             "there are not checked; a plane cut away on purpose under an RF feed makes the next plane down its "
             "reference. A line rate of 0 takes each net's rate from its interface (USB 2 0.48, USB 3 10, PCIe 16 "
             "Gb/s ...); a stub is kept under 300 mil per Gb/s. Fill the zones first." ) );

    m_netList = list( m_right, m_rightSizer, _( "Nets" ),
                      { _( "Net" ), _( "Interface" ), _( "Length" ), _( "Solid %" ), _( "Gap" ), _( "Edge" ), _( "Far" ),
                        _( "Antenna" ), _( "Splits" ), _( "Worst stub" ), _( "Stub limit" ) },
                      110 );
    m_findList = list( m_right, m_rightSizer, _( "Findings" ), { wxString(), _( "Check" ), _( "Net" ), _( "Description" ) },
                       170 );
    m_findList->SetColumnWidth( 0, FromDIP( 64 ) );
    m_findList->SetColumnWidth( 1, FromDIP( 110 ) );
    m_findList->SetColumnWidth( 2, FromDIP( 120 ) );
    m_findList->SetColumnWidth( 3, FromDIP( 900 ) );

    m_drillList = list( m_right, m_rightSizer, _( "Backdrill plan" ),
                        { _( "Net" ), _( "Via" ), _( "From" ), _( "Through" ), _( "Must not cut" ), _( "Drill" ),
                          _( "Depth" ), _( "Stub before / after" ) },
                        80 );
    m_drillNotes = new HTML_WINDOW( m_drillList->GetParent(), wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 44 ) ) );
    m_drillList->GetContainingSizer()->Add( m_drillNotes, 0, wxEXPAND | wxALL, 2 );

    // the tables get the room: the verdict is a few lines here, with no map under it
    m_rightSizer->GetItem( (size_t) 0 )->SetProportion( 0 );
    m_rightSizer->GetItem( (size_t) 1 )->SetProportion( 2 );
    m_rightSizer->GetItem( (size_t) 2 )->SetProportion( 3 );
    m_rightSizer->GetItem( (size_t) 3 )->SetProportion( 2 );
    m_drillList->SetColumnWidth( 0, FromDIP( 190 ) );
    m_drillList->SetColumnWidth( 7, FromDIP( 150 ) );
    m_netList->SetColumnWidth( 0, FromDIP( 190 ) );
    m_findList->SetColumnWidth( 2, FromDIP( 170 ) );

    // a list's best size is the sum of its columns: keep the wide tables from pushing the dialog off the screen
    m_netList->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 110 ) ) );
    m_findList->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 170 ) ) );
    m_drillList->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 80 ) ) );
    m_summary->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 130 ) ) );

    // Backdrill Vias beside Run
    m_backdrillButton = new wxButton( this, wxID_ANY, _( "Backdrill Vias" ) );
    m_backdrillButton->Disable();

    if( wxSizer* buttons = m_runButton->GetContainingSizer() )
        buttons->Insert( 1, m_backdrillButton, 0, wxALL, 5 );

    m_backdrillButton->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { applyBackdrills(); } );

    m_findList->Bind( wxEVT_LIST_ITEM_SELECTED,
                      [this]( wxListEvent& e )
                      {
                          if( !m_res || e.GetIndex() < 0 || e.GetIndex() >= (long) m_shown.size() )
                              return;

                          m_selected = m_shown[e.GetIndex()];
                          const SI_FINDING& f = m_res->findings[m_selected];
                          restyle();

                          if( f.hasAt )
                              m_frame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( f.at.x ), pcbIUScale.mmToIU( f.at.y ) ) );
                      } );
    m_drillList->Bind( wxEVT_LIST_ITEM_SELECTED,
                       [this]( wxListEvent& e )
                       {
                           if( m_res && e.GetIndex() >= 0 && e.GetIndex() < (long) m_res->backdrill.size() )
                           {
                               const PT& p = m_res->backdrill[e.GetIndex()].at;
                               m_frame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( p.x ), pcbIUScale.mmToIU( p.y ) ) );
                           }
                       } );
    m_netList->Bind( wxEVT_LIST_ITEM_ACTIVATED,
                     [this]( wxListEvent& e )
                     {
                         // the net's first finding, if it has one
                         if( !m_res || e.GetIndex() < 0 || e.GetIndex() >= (long) m_res->nets.size() )
                             return;

                         const std::string& net = m_res->nets[e.GetIndex()].net;

                         for( size_t i = 0; i < m_shown.size(); i++ )
                         {
                             if( Bare( m_res->findings[m_shown[i]].net ) == net )
                             {
                                 m_findList->SetItemState( (long) i, wxLIST_STATE_SELECTED | wxLIST_STATE_FOCUSED,
                                                           wxLIST_STATE_SELECTED | wxLIST_STATE_FOCUSED );
                                 m_findList->EnsureVisible( (long) i );
                                 break;
                             }
                         }
                     } );
    m_showOnBoard->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_si.show = m_showOnBoard->GetValue(); restyle(); } );

    setSummary( _( "Run the check to see how the fast nets' return path and via stubs fare." ) );
    finishDialogSettings();
    SetSize( FromDIP( wxSize( 1060, 800 ) ) );

    // as the web editor's dialog, the check runs when it opens
    CallAfter( [this]() { run(); } );
}


std::function<void()> DIALOG_SIGNAL_INTEGRITY::prepareRun( wxString& aError )
{
    s_si.scope = std::max( 0, m_scope->GetSelection() );
    s_si.nets = m_nets->GetValue();
    s_si.rate = numOf( m_rate, 0 );
    s_si.stub = numOf( m_stub, 0 );
    s_si.margin = numOf( m_margin, 3 );
    s_si.reach = numOf( m_reach, 5.08 );
    s_si.show = m_showOnBoard->GetValue();

    m_options = SI_OPTIONS();
    m_options.all = s_si.scope == 1;

    wxString list = s_si.nets;
    list.Replace( wxS( "," ), wxS( " " ) );

    for( const wxString& n : wxSplit( list, ' ' ) )
    {
        wxString t = n;
        t.Trim( true ).Trim( false );

        if( !t.IsEmpty() )
            m_options.nets.push_back( t.ToStdString() );
    }

    m_options.rateGbps = s_si.rate > 0 ? s_si.rate : 0;
    m_options.maxStubMm = s_si.stub > 0 ? s_si.stub : 0;
    m_options.margin = s_si.margin > 0 ? s_si.margin : 0;
    m_options.returnViaMm = s_si.reach > 0 ? s_si.reach : 0;

    (void) aError;
    m_phys = ReadBoard( m_frame->GetBoard() );
    m_res.reset();
    m_selected = -1;
    m_backdrillButton->Disable();

    return [this]()
    {
        m_res = std::make_unique<SI_RESULT>( SiCheck( *m_phys, m_options ) );
    };
}


void DIALOG_SIGNAL_INTEGRITY::showResult()
{
    if( !m_res )
        return;

    const SI_RESULT& r = *m_res;
    wxString         html;
    html << wxS( "<b><font color='" ) << ( r.ok ? wxS( "#2a8a3a" ) : wxS( "#cc3333" ) ) << wxS( "'>" )
         << ( r.ok ? _( "No errors" ) : _( "Needs work" ) ) << wxS( "</font></b>" );

    for( const std::string& t : SiSummary( r ) )
        html << wxS( "<div>" ) << esc( t ) << wxS( "</div>" );

    html << wxS( "<div><font color='#888888'>" ) << _( "Stackup:" ) << wxS( " " ) << esc( r.stackup )
         << wxS( "</font></div>" );

    for( const std::string& t : r.notes )
        html << wxS( "<div><font color='#888888'>" ) << esc( t ) << wxS( "</font></div>" );

    setSummary( html );

    m_netList->DeleteAllItems();

    for( const SI_NET& n : r.nets )
    {
        long i = m_netList->InsertItem( m_netList->GetItemCount(), wxString::FromUTF8( n.net ) );
        m_netList->SetItem( i, 1, wxString::FromUTF8( n.iface.empty() ? n.kind : n.iface ) );
        m_netList->SetItem( i, 2, mmText( n.lengthMm ) );
        m_netList->SetItem( i, 3, wxString::FromUTF8( Num( n.solidPct, 1 ) ) );
        m_netList->SetItem( i, 4, wxString::FromUTF8( Num( n.gapMm, 2 ) ) );
        m_netList->SetItem( i, 5, wxString::FromUTF8( Num( n.edgeMm, 2 ) ) );
        m_netList->SetItem( i, 6, wxString::FromUTF8( Num( n.farMm, 2 ) ) );
        m_netList->SetItem( i, 7, n.antennaMm ? wxString::FromUTF8( Num( *n.antennaMm, 2 ) ) : wxString() );
        m_netList->SetItem( i, 8, wxString::Format( wxS( "%d" ), n.splits ) );
        m_netList->SetItem( i, 9, n.worstStubMm ? mmText( *n.worstStubMm, 3 ) : wxString() );
        m_netList->SetItem( i, 10, n.maxStubMm ? mmText( *n.maxStubMm, 2 ) : wxString() );
    }

    // errors, then warnings, then notes, each in the order found
    m_shown.clear();

    for( const char* level : { "error", "warning", "note" } )
    {
        for( size_t i = 0; i < r.findings.size(); i++ )
        {
            if( r.findings[i].level == level )
                m_shown.push_back( (int) i );
        }
    }

    m_findList->DeleteAllItems();

    for( int fi : m_shown )
    {
        const SI_FINDING& f = r.findings[fi];
        wxString          lvl = f.level == "error" ? _( "Error" ) : f.level == "warning" ? _( "Warning" ) : _( "Note" );
        long              i = m_findList->InsertItem( m_findList->GetItemCount(), lvl );
        m_findList->SetItem( i, 1, wxString::FromUTF8( f.rule ) );
        m_findList->SetItem( i, 2, wxString::FromUTF8( f.net ) );
        m_findList->SetItem( i, 3, wxString::FromUTF8( f.text ) );
        m_findList->SetItemTextColour( i, levelColour( f.level, 1 ).Darkened( 0.15 ).ToColour() );
    }

    m_drillList->DeleteAllItems();
    bool any = false;

    for( const SI_BACKDRILL_PLAN& b : r.backdrill )
    {
        long i = m_drillList->InsertItem( m_drillList->GetItemCount(), wxString::FromUTF8( b.net ) );
        m_drillList->SetItem( i, 1, whereText( b.at ) );
        m_drillList->SetItem( i, 2, wxString::FromUTF8( b.start ) );
        m_drillList->SetItem( i, 3, wxString::FromUTF8( b.end ) );
        m_drillList->SetItem( i, 4, wxString::FromUTF8( b.mustNotCut ) );
        m_drillList->SetItem( i, 5, mmText( b.size, 3 ) );
        m_drillList->SetItem( i, 6, mmText( b.depthMm, 3 ) );
        m_drillList->SetItem( i, 7, wxString::FromUTF8( Num( b.stubBeforeMm, 3 ) + " / " + Num( b.stubAfterMm, 3 ) + " mm" ) );
        any = any || !b.id.empty();
    }

    wxString notes;

    if( r.backdrill.empty() )
    {
        notes = r.vias.empty() ? _( "No vias on these nets." )
                               : wxString::Format( _( "%d vias checked; no stub is too long." ), (int) r.vias.size() );
    }
    else
    {
        for( const SI_BACKDRILL_PLAN& b : r.backdrill )
        {
            if( !b.warning.empty() )
                notes << wxS( "<div>" ) << esc( b.net ) << wxS( " " ) << whereText( b.at ) << wxS( ": " ) << esc( b.warning )
                      << wxS( "</div>" );
        }
    }

    m_drillNotes->SetPage( wxS( "<html><body><font color='#888888'>" ) + notes + wxS( "</font></body></html>" ) );
    m_backdrillButton->Enable( any );
    restyle();
}


void DIALOG_SIGNAL_INTEGRITY::restyle()
{
    std::vector<ANALYSIS_OVERLAY::PIN> pins;

    if( m_res )
    {
        for( size_t i = 0; i < m_res->findings.size(); i++ )
        {
            const SI_FINDING& f = m_res->findings[i];

            if( !f.hasAt )
                continue;

            bool sel = (int) i == m_selected;
            pins.push_back( { f.at.x, f.at.y, sel ? 0.9 : 0.5, sel ? 0.15 : 0.08,
                              levelColour( f.level, sel ? 1 : 0.85 ), true } );
        }

        // planned backdrills: a ring the size of the drill
        for( const SI_BACKDRILL_PLAN& b : m_res->backdrill )
        {
            pins.push_back( { b.at.x, b.at.y, b.size / 2 + 0.12, 0.06,
                              KIGFX::COLOR4D( 200 / 255.0, 120 / 255.0, 1, 0.95 ), false } );
        }
    }

    setPins( std::move( pins ) );
}


void DIALOG_SIGNAL_INTEGRITY::applyBackdrills()
{
    if( !m_res || m_res->backdrill.empty() )
        return;

    BOARD*       board = m_frame->GetBoard();
    BOARD_COMMIT commit( m_frame );
    std::set<PCB_VIA*> touched;

    for( const SI_BACKDRILL_PLAN& b : m_res->backdrill )
    {
        if( b.id.empty() )
            continue;

        KIID      id( b.id );
        PCB_VIA*  via = nullptr;

        for( PCB_TRACK* t : board->Tracks() )
        {
            if( t->Type() == PCB_VIA_T && t->m_Uuid == id )
            {
                via = static_cast<PCB_VIA*>( t );
                break;
            }
        }

        PCB_LAYER_ID start = board->GetLayerID( wxString::FromUTF8( b.start ) );
        PCB_LAYER_ID end = board->GetLayerID( wxString::FromUTF8( b.end ) );

        if( !via || start == UNDEFINED_LAYER || end == UNDEFINED_LAYER )
            continue;

        int  size = pcbIUScale.mmToIU( b.size );
        bool front = start == F_Cu;

        // already drilled that way
        if( front ? via->GetSecondaryDrillSize() == std::optional<int>( size ) && via->GetSecondaryDrillStartLayer() == start
                            && via->GetSecondaryDrillEndLayer() == end
                  : via->GetTertiaryDrillSize() == std::optional<int>( size ) && via->GetTertiaryDrillStartLayer() == start
                            && via->GetTertiaryDrillEndLayer() == end )
            continue;

        if( !touched.count( via ) )
        {
            commit.Modify( via );
            touched.insert( via );
        }

        if( front )
        {
            via->SetSecondaryDrillSize( std::optional<int>( size ) );
            via->SetSecondaryDrillStartLayer( start );
            via->SetSecondaryDrillEndLayer( end );
        }
        else
        {
            via->SetTertiaryDrillSize( std::optional<int>( size ) );
            via->SetTertiaryDrillStartLayer( start );
            via->SetTertiaryDrillEndLayer( end );
        }
    }

    if( touched.empty() )
    {
        setSummary( _( "Those vias are already backdrilled that way." ) );
        return;
    }

    commit.Push( _( "Backdrill Vias" ) );
    m_frame->ShowInfoBarMsg( wxString::Format( _( "Backdrilled %d via(s); the drill files now carry them." ),
                                                (int) touched.size() ),
                             true );
    run();
}
