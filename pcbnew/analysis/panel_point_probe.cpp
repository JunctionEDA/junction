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

#include "panel_point_probe.h"

#include <algorithm>
#include <cmath>
#include <functional>
#include <map>

#include <base_units.h>
#include <board.h>
#include <pcb_draw_panel_gal.h>
#include <pcb_edit_frame.h>
#include <view/view.h>
#include <widgets/ui_common.h>
#include <widgets/wx_grid.h>

#include <wx/aui/framemanager.h>
#include <wx/button.h>
#include <wx/dcbuffer.h>
#include <wx/dcclient.h>
#include <wx/graphics.h>
#include <wx/listctrl.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/stattext.h>

#include "analysis_json.h"
#include "board_physics.h"

using json = nlohmann::json;


namespace
{

enum GRID_COLS
{
    COL_NAME = 0,
    COL_VALUE,
    COL_UNIT,
    COL_SOURCE,
    COL_COUNT
};


/// Value, Unit and Source as wide as their widest text (a long position or net name is not cut off), each
/// within a share of the width; Quantity takes the rest.
static void fitColumns( wxGrid* aGrid, int aWidth )
{
    wxClientDC dc( aGrid->GetGridWindow() );
    dc.SetFont( aGrid->GetDefaultCellFont() );
    int pad = aGrid->FromDIP( 12 );
    int value = dc.GetTextExtent( _( "Value" ) ).x + pad;
    int unit = dc.GetTextExtent( _( "Unit" ) ).x + pad;
    int source = dc.GetTextExtent( _( "Source" ) ).x + pad;

    for( int r = 0; r < aGrid->GetNumberRows(); r++ )
    {
        int rows = 0, cols = 0;
        aGrid->GetCellSize( r, COL_NAME, &rows, &cols );

        if( cols > 1 )
            continue;   // a section title or a note across the row

        value = std::max( value, dc.GetTextExtent( aGrid->GetCellValue( r, COL_VALUE ) ).x + pad );
        unit = std::max( unit, dc.GetTextExtent( aGrid->GetCellValue( r, COL_UNIT ) ).x + pad );
        source = std::max( source, dc.GetTextExtent( aGrid->GetCellValue( r, COL_SOURCE ) ).x + pad );
    }

    int w = std::max( 100, aWidth );
    value = std::min( value, w * 30 / 100 );
    unit = std::min( unit, w * 15 / 100 );
    source = std::min( source, w * 22 / 100 );
    aGrid->SetColSize( COL_NAME, std::max( 0, w - value - unit - source ) );
    aGrid->SetColSize( COL_VALUE, value );
    aGrid->SetColSize( COL_UNIT, unit );
    aGrid->SetColSize( COL_SOURCE, source );
}


wxString u8( const std::string& aText )
{
    return wxString::FromUTF8( aText );
}


std::string str( const json& aObj, const char* aKey )
{
    if( !aObj.is_object() || !aObj.contains( aKey ) )
        return std::string();

    const json& v = aObj[aKey];

    if( v.is_string() )
        return v.get<std::string>();

    if( v.is_number() || v.is_boolean() )
        return v.dump();

    return std::string();
}


bool num( const json& aObj, const char* aKey, double& aOut )
{
    if( !aObj.is_object() || !aObj.contains( aKey ) || !aObj[aKey].is_number() )
        return false;

    aOut = aObj[aKey].get<double>();
    return std::isfinite( aOut );
}


wxString fmtNum( double v )
{
    if( !std::isfinite( v ) )
        return wxS( "-" );

    if( std::fabs( v ) >= 1e-9 && std::fabs( v - std::round( v ) ) < 1e-9 && std::fabs( v ) < 1e9 )
        return wxString::Format( wxS( "%.0f" ), v );

    return wxString::Format( wxS( "%.4g" ), v );
}


/// The si-analysis plot colours (dialog_board_analysis.cpp SI_PLOT_PANEL), one per quantity.
wxColour seriesColour( const std::string& aName, size_t aIndex )
{
    static const unsigned RGB[] = { 0x2b6cb0, 0xc05621, 0x2f855a, 0x6b46c1, 0xb83280, 0x2c7a7b, 0x975a16 };
    size_t                i = aIndex;

    if( aName == "V" )
        i = 0;
    else if( aName == "I" )
        i = 1;
    else if( aName == "T" )
        i = 2;
    else if( aName == "Z0" )
        i = 3;

    unsigned c = RGB[i % 7];
    return wxColour( ( c >> 16 ) & 255, ( c >> 8 ) & 255, c & 255 );
}

} // namespace


/**
 * The profile under the rows: every series of the answer's profile against the distance along the net's path,
 * one strip each (its own scale), sharing the distance axis, with a cursor at the probed point.  White, a grey
 * 1-2-5 grid and thin lines, as the signal integrity plots.  Hovering reads the series off at the pointer; a click
 * analyzes that point of the path.
 */
class POINT_PROFILE_PLOT : public wxPanel
{
public:
    POINT_PROFILE_PLOT( wxWindow* aParent ) :
            wxPanel( aParent, wxID_ANY, wxDefaultPosition, wxDefaultSize, wxFULL_REPAINT_ON_RESIZE )
    {
        SetBackgroundStyle( wxBG_STYLE_PAINT );
        SetMinSize( FromDIP( wxSize( 240, 120 ) ) );
        Bind( wxEVT_PAINT, &POINT_PROFILE_PLOT::onPaint, this );
        Bind( wxEVT_SIZE, [this]( wxSizeEvent& e ) { Refresh(); e.Skip(); } );
        Bind( wxEVT_MOTION, &POINT_PROFILE_PLOT::onMotion, this );
        Bind( wxEVT_LEAVE_WINDOW,
              [this]( wxMouseEvent& e )
              {
                  m_hoverS = NAN;
                  Refresh();
                  e.Skip();
              } );
        Bind( wxEVT_LEFT_DOWN, &POINT_PROFILE_PLOT::onClick, this );
        Clear( _( "No profile" ) );
    }

    std::function<void( double )> m_onPick;

    void Clear( const wxString& aMessage )
    {
        m_s.clear();
        m_series.clear();
        m_message = aMessage;
        m_hoverS = NAN;
        UnsetToolTip();
        Refresh();
    }

    void Set( const json& aProfile )
    {
        m_s.clear();
        m_series.clear();
        m_hoverS = NAN;
        m_probeS = NAN;

        if( aProfile.is_object() && aProfile.contains( "s_mm" ) && aProfile["s_mm"].is_array() )
        {
            for( const json& v : aProfile["s_mm"] )
                m_s.push_back( v.is_number() ? v.get<double>() : NAN );
        }

        num( aProfile, "probe_s_mm", m_probeS );

        if( aProfile.is_object() && aProfile.contains( "series" ) && aProfile["series"].is_array() )
        {
            for( const json& sr : aProfile["series"] )
            {
                SERIES s;
                s.name = str( sr, "name" );
                s.unit = str( sr, "unit" );

                if( sr.contains( "values" ) && sr["values"].is_array() )
                {
                    for( const json& v : sr["values"] )
                        s.v.push_back( v.is_number() ? v.get<double>() : NAN );
                }

                if( !s.v.empty() )
                    m_series.push_back( std::move( s ) );
            }
        }

        if( m_s.size() < 2 || m_series.empty() )
        {
            Clear( _( "No profile along a path at this point" ) );
            return;
        }

        SetToolTip( _( "Click to analyze that point of the path" ) );
        Refresh();
    }

private:
    struct SERIES
    {
        std::string         name, unit;
        std::vector<double> v;
    };

    static double tick( double aSpan, int aDivisions )
    {
        double raw = aSpan / std::max( 1, aDivisions );

        if( !( raw > 0 ) )
            return 1;

        double p = std::pow( 10.0, std::floor( std::log10( raw ) ) );

        for( double k : { 1.0, 2.0, 5.0, 10.0 } )
        {
            if( k * p >= raw )
                return k * p;
        }

        return raw;
    }

    double s0() const { return m_s.empty() ? 0 : m_s.front(); }
    double s1() const { return m_s.empty() ? 1 : m_s.back(); }

    double sAtX( double x ) const
    {
        double w = std::max( 1.0, m_x1 - m_x0 );
        return s0() + ( x - m_x0 ) / w * ( s1() - s0() );
    }

    double valueAt( const SERIES& aSeries, double aS ) const
    {
        size_t n = std::min( aSeries.v.size(), m_s.size() );

        if( n == 0 )
            return NAN;

        if( aS <= m_s[0] )
            return aSeries.v[0];

        for( size_t k = 1; k < n; k++ )
        {
            if( aS <= m_s[k] )
            {
                double ds = m_s[k] - m_s[k - 1];
                double f = ds > 0 ? ( aS - m_s[k - 1] ) / ds : 0;
                return aSeries.v[k - 1] + f * ( aSeries.v[k] - aSeries.v[k - 1] );
            }
        }

        return aSeries.v[n - 1];
    }

    void onMotion( wxMouseEvent& aEvent )
    {
        if( !m_s.empty() && aEvent.GetX() >= m_x0 && aEvent.GetX() <= m_x1 )
            m_hoverS = sAtX( aEvent.GetX() );
        else
            m_hoverS = NAN;

        Refresh();
        aEvent.Skip();
    }

    void onClick( wxMouseEvent& aEvent )
    {
        if( !m_s.empty() && m_onPick && aEvent.GetX() >= m_x0 && aEvent.GetX() <= m_x1 )
            m_onPick( sAtX( aEvent.GetX() ) );

        aEvent.Skip();
    }

    void onPaint( wxPaintEvent& )
    {
        wxAutoBufferedPaintDC dc( this );
        wxSize                sz = GetClientSize();
        const wxColour        bg( 255, 255, 255 );
        const wxColour        text( 0x11, 0x11, 0x13 );
        const wxColour        muted( 0x71, 0x71, 0x7a );
        const wxColour        grid( 208, 208, 208 );

        dc.SetBackground( wxBrush( bg ) );
        dc.Clear();

        std::unique_ptr<wxGraphicsContext> gc( wxGraphicsContext::Create( dc ) );

        if( !gc )
            return;

        wxFont font = GetFont();
        font.SetPointSize( std::max( 7, font.GetPointSize() - 1 ) );
        gc->SetFont( font, text );

        auto textAt = [&]( const wxString& s, double x, double y, int anchor, const wxColour& c )
        {
            double w, h;
            gc->SetFont( font, c );
            gc->GetTextExtent( s, &w, &h );
            gc->DrawText( s, anchor == 0 ? x : anchor == 1 ? x - w / 2 : x - w, y - h * 0.8 );
        };

        auto line = [&]( double x1, double y1, double x2, double y2 )
        {
            wxGraphicsPath p = gc->CreatePath();
            p.MoveToPoint( x1, y1 );
            p.AddLineToPoint( x2, y2 );
            gc->StrokePath( p );
        };

        if( m_s.empty() || m_series.empty() )
        {
            double w, h;
            gc->SetFont( font, muted );
            gc->GetTextExtent( m_message, &w, &h );
            gc->DrawText( m_message, ( sz.x - w ) / 2, ( sz.y - h ) / 2 );
            return;
        }

        const double W = sz.x, H = sz.y;
        const double ml = FromDIP( 54 ), mr = FromDIP( 12 ), mt = FromDIP( 8 ), mb = FromDIP( 30 );
        const double gap = FromDIP( 8 );
        const size_t n = m_series.size();
        const double stripH = ( H - mt - mb - gap * ( n - 1 ) ) / n;

        m_x0 = ml;
        m_x1 = W - mr;

        if( m_x1 - m_x0 < 20 || stripH < 16 )
            return;

        const double a = s0(), b = s1();
        auto         X = [&]( double s ) { return ml + ( s - a ) / ( b - a ? b - a : 1 ) * ( m_x1 - m_x0 ); };
        const double dx = tick( b - a, 8 );

        for( size_t i = 0; i < n; i++ )
        {
            const SERIES& sr = m_series[i];
            const double  top = mt + i * ( stripH + gap ), bot = top + stripH;
            double        lo = INFINITY, hi = -INFINITY;

            for( double v : sr.v )
            {
                if( std::isfinite( v ) )
                {
                    lo = std::min( lo, v );
                    hi = std::max( hi, v );
                }
            }

            if( !std::isfinite( lo ) )
            {
                lo = 0;
                hi = 1;
            }

            if( hi - lo < 1e-12 )
            {
                double pad = std::max( 1e-6, std::fabs( hi ) * 0.05 );
                lo -= pad;
                hi += pad;
            }

            double pad = ( hi - lo ) * 0.08;
            lo -= pad;
            hi += pad;

            auto Y = [&]( double v ) { return top + ( hi - v ) / ( hi - lo ) * stripH; };

            // the grid: distance 1-2-5 across, the quantity 1-2-5 up
            gc->SetPen( wxPen( grid, 1 ) );

            for( double x = std::ceil( a / dx ) * dx; x <= b + 1e-9; x += dx )
                line( X( x ), top, X( x ), bot );

            const double dy = tick( hi - lo, std::max( 2, (int) ( stripH / FromDIP( 22 ) ) ) );

            for( double y = std::ceil( lo / dy ) * dy; y <= hi + 1e-9; y += dy )
            {
                gc->SetPen( wxPen( grid, 1 ) );
                line( ml, Y( y ), m_x1, Y( y ) );
                textAt( fmtNum( std::fabs( y ) < dy * 1e-6 ? 0.0 : y ), ml - 4, Y( y ) + 4, 2, muted );
            }

            gc->SetPen( wxPen( grid, 1 ) );
            gc->SetBrush( *wxTRANSPARENT_BRUSH );
            gc->DrawRectangle( ml, top, m_x1 - ml, stripH );

            // the series
            wxColour       col = seriesColour( sr.name, i );
            wxGraphicsPath p = gc->CreatePath();
            bool           first = true;

            gc->Clip( ml, top, m_x1 - ml, stripH );

            for( size_t k = 0; k < sr.v.size() && k < m_s.size(); k++ )
            {
                if( !std::isfinite( sr.v[k] ) || !std::isfinite( m_s[k] ) )
                {
                    first = true;
                    continue;
                }

                if( first )
                    p.MoveToPoint( X( m_s[k] ), Y( sr.v[k] ) );
                else
                    p.AddLineToPoint( X( m_s[k] ), Y( sr.v[k] ) );

                first = false;
            }

            gc->SetPen( wxPen( col, 1.5 ) );
            gc->StrokePath( p );
            gc->ResetClip();

            wxString name = u8( sr.name ) + ( sr.unit.empty() ? wxString() : wxS( " (" ) + u8( sr.unit ) + wxS( ")" ) );
            textAt( name, ml + 6, top + FromDIP( 13 ), 0, col );

            // the probed point and the pointer
            if( std::isfinite( m_probeS ) )
            {
                gc->SetPen( wxPen( text, 1 ) );
                line( X( m_probeS ), top, X( m_probeS ), bot );

                textAt( fmtNum( valueAt( sr, m_probeS ) ), X( m_probeS ) + 4, top + FromDIP( 13 ), 0, text );
            }

            if( std::isfinite( m_hoverS ) )
            {
                gc->SetPen( wxPen( muted, 1, wxPENSTYLE_SHORT_DASH ) );
                line( X( m_hoverS ), top, X( m_hoverS ), bot );
                textAt( fmtNum( valueAt( sr, m_hoverS ) ) + ( sr.unit.empty() ? wxString() : wxS( " " ) + u8( sr.unit ) ),
                        m_x1 - 4, top + FromDIP( 13 ), 2, col );
            }
        }

        // the distance axis under the last strip
        const double axisY = H - mb;

        for( double x = std::ceil( a / dx ) * dx; x <= b + 1e-9; x += dx )
            textAt( fmtNum( std::fabs( x ) < dx * 1e-6 ? 0.0 : x ), X( x ), axisY + FromDIP( 13 ), 1, muted );

        wxString axis = _( "mm along the path from the source" );

        if( std::isfinite( m_hoverS ) )
            axis += wxString::Format( wxS( "   %s mm" ), fmtNum( m_hoverS ) );

        textAt( axis, ( ml + m_x1 ) / 2, H - FromDIP( 3 ), 1, muted );
    }

    std::vector<double> m_s;
    std::vector<SERIES> m_series;
    double              m_probeS = NAN;
    double              m_hoverS = NAN;
    double              m_x0 = 0, m_x1 = 1;
    wxString            m_message;
};


PANEL_POINT_PROBE::PANEL_POINT_PROBE( PCB_EDIT_FRAME* aFrame ) :
        wxPanel( aFrame, wxID_ANY, wxDefaultPosition, wxDefaultSize, wxTAB_TRAVERSAL ),
        m_frame( aFrame ),
        m_result( std::make_shared<json>() )
{
    wxBoxSizer* top = new wxBoxSizer( wxVERTICAL );

    // the header: what was probed, then Pin and Clear
    wxBoxSizer* header = new wxBoxSizer( wxHORIZONTAL );
    m_title = new wxStaticText( this, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize,
                                wxST_ELLIPSIZE_END );
    m_title->SetFont( KIUI::GetControlFont( this ).Bold() );
    m_status = new wxStaticText( this, wxID_ANY, wxEmptyString );
    m_status->SetFont( KIUI::GetInfoFont( this ) );
    m_status->SetForegroundColour( wxColour( 0x71, 0x71, 0x7a ) );
    m_pinButton = new wxButton( this, wxID_ANY, _( "Pin" ), wxDefaultPosition, wxDefaultSize, wxBU_EXACTFIT );
    m_pinButton->SetToolTip( _( "Keep this probe to compare it with others" ) );
    m_clearButton = new wxButton( this, wxID_ANY, _( "Clear" ), wxDefaultPosition, wxDefaultSize, wxBU_EXACTFIT );
    m_clearButton->SetToolTip( _( "Clear the probe and its marker on the board" ) );

    header->Add( m_title, 1, wxALIGN_CENTER_VERTICAL | wxRIGHT, FromDIP( 8 ) );
    header->Add( m_status, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, FromDIP( 8 ) );
    header->Add( m_pinButton, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, FromDIP( 4 ) );
    header->Add( m_clearButton, 0, wxALIGN_CENTER_VERTICAL );
    top->Add( header, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, FromDIP( 4 ) );

    // the body: the rows, the profile, the pinned probes
    wxBoxSizer* body = new wxBoxSizer( wxHORIZONTAL );

    m_grid = new WX_GRID( this, wxID_ANY, wxDefaultPosition, wxDefaultSize, 0 );
    m_grid->CreateGrid( 0, COL_COUNT );
    m_grid->EnableEditing( false );
    m_grid->EnableGridLines( true );
    m_grid->EnableDragGridSize( false );
    m_grid->EnableDragColMove( false );
    m_grid->EnableDragRowSize( false );
    m_grid->SetMargins( 0, 0 );
    m_grid->SetRowLabelSize( 0 );
    m_grid->SetColLabelValue( COL_NAME, _( "Quantity" ) );
    m_grid->SetColLabelValue( COL_VALUE, _( "Value" ) );
    m_grid->SetColLabelValue( COL_UNIT, _( "Unit" ) );
    m_grid->SetColLabelValue( COL_SOURCE, _( "Source" ) );
    m_grid->SetColLabelSize( wxGRID_AUTOSIZE );
    m_grid->SetColLabelAlignment( wxALIGN_LEFT, wxALIGN_CENTER );
    m_grid->SetDefaultCellAlignment( wxALIGN_LEFT, wxALIGN_CENTER );
    m_grid->SetDefaultCellFont( KIUI::GetControlFont( this ) );
    m_grid->SetMinSize( FromDIP( wxSize( 300, 100 ) ) );

    m_grid->Bind( wxEVT_SIZE,
                  [this]( wxSizeEvent& e )
                  {
                      fitColumns( m_grid, e.GetSize().x - FromDIP( 18 ) );
                      e.Skip();
                  } );

    // the source of a row (and its note) as the row's tooltip
    m_grid->GetGridWindow()->Bind( wxEVT_MOTION,
                                   [this]( wxMouseEvent& e )
                                   {
                                       wxPoint p = m_grid->CalcUnscrolledPosition( e.GetPosition() );
                                       int     row = m_grid->YToRow( p.y );
                                       wxString tip;

                                       if( row >= 0 && row < (int) m_rowTips.size() )
                                           tip = m_rowTips[row];

                                       if( tip.IsEmpty() )
                                           m_grid->GetGridWindow()->UnsetToolTip();
                                       else if( m_grid->GetGridWindow()->GetToolTipText() != tip )
                                           m_grid->GetGridWindow()->SetToolTip( tip );

                                       e.Skip();
                                   } );

    m_plot = new POINT_PROFILE_PLOT( this );
    m_plot->m_onPick = [this]( double s ) { reprobeAlongPath( s ); };

    wxBoxSizer*   pinCol = new wxBoxSizer( wxVERTICAL );
    wxStaticText* pinLabel = new wxStaticText( this, wxID_ANY, _( "Pinned probes" ) );
    pinLabel->SetFont( KIUI::GetInfoFont( this ) );
    m_pins = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, FromDIP( wxSize( 220, -1 ) ), wxLC_REPORT );
    m_pins->InsertColumn( 0, _( "Probe" ), wxLIST_FORMAT_LEFT, FromDIP( 110 ) );
    m_pins->InsertColumn( 1, _( "V" ), wxLIST_FORMAT_RIGHT, FromDIP( 54 ) );
    m_pins->InsertColumn( 2, _( "T" ), wxLIST_FORMAT_RIGHT, FromDIP( 50 ) );
    m_pins->SetToolTip( _( "Select one pinned probe to show it, or two to compare them" ) );
    m_unpinButton = new wxButton( this, wxID_ANY, _( "Remove" ), wxDefaultPosition, wxDefaultSize, wxBU_EXACTFIT );

    pinCol->Add( pinLabel, 0, wxBOTTOM, FromDIP( 2 ) );
    pinCol->Add( m_pins, 1, wxEXPAND );
    pinCol->Add( m_unpinButton, 0, wxTOP | wxALIGN_RIGHT, FromDIP( 4 ) );

    body->Add( m_grid, 5, wxEXPAND | wxRIGHT, FromDIP( 4 ) );
    body->Add( m_plot, 6, wxEXPAND | wxRIGHT, FromDIP( 4 ) );
    body->Add( pinCol, 0, wxEXPAND );
    top->Add( body, 1, wxEXPAND | wxALL, FromDIP( 4 ) );

    SetSizer( top );

    m_pinButton->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { pinCurrent(); } );
    m_clearButton->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { ClearProbe(); } );
    m_unpinButton->Bind( wxEVT_BUTTON,
                         [this]( wxCommandEvent& )
                         {
                             std::vector<long> sel;

                             for( long i = m_pins->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );
                                  i >= 0; i = m_pins->GetNextItem( i, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED ) )
                             {
                                 sel.push_back( i );
                             }

                             for( auto it = sel.rbegin(); it != sel.rend(); ++it )
                             {
                                 if( *it < (long) m_pinned.size() )
                                     m_pinned.erase( m_pinned.begin() + *it );
                             }

                             updatePinList();
                             showProbe();
                             refreshOverlay();
                         } );
    m_pins->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& ) { onPinSelection(); } );
    m_pins->Bind( wxEVT_LIST_ITEM_DESELECTED, [this]( wxListEvent& ) { onPinSelection(); } );

    m_poll.SetOwner( this );
    Bind( wxEVT_TIMER, &PANEL_POINT_PROBE::onPoll, this, m_poll.GetId() );

    // closing the pane takes the marker off the board
    m_frame->Bind( wxEVT_AUI_PANE_CLOSE, &PANEL_POINT_PROBE::onPaneClose, this );

    showProbe();
}


PANEL_POINT_PROBE::~PANEL_POINT_PROBE()
{
    m_poll.Stop();

    if( m_job.valid() )
        m_job.wait();

    // the frame takes the overlay off the view before the canvas goes (DetachFromCanvas); here only when this
    // pane goes on its own
    if( m_overlayInView && !m_detached && m_frame && m_frame->GetCanvas() )
        m_frame->GetCanvas()->GetView()->Remove( &m_overlay );
}


void PANEL_POINT_PROBE::DetachFromCanvas()
{
    m_poll.Stop();

    if( m_job.valid() )
        m_job.wait();

    if( m_overlayInView && m_frame && m_frame->GetCanvas() )
        m_frame->GetCanvas()->GetView()->Remove( &m_overlay );

    m_overlayInView = false;
    m_detached = true;
}


void PANEL_POINT_PROBE::onPaneClose( wxAuiManagerEvent& aEvent )
{
    if( aEvent.GetPane() && aEvent.GetPane()->window == this )
    {
        m_hasProbe = false;
        m_probe = PROBE();
        showProbe();
        refreshOverlay();
    }

    aEvent.Skip();
}


void PANEL_POINT_PROBE::Probe( const VECTOR2I& aPos, PCB_LAYER_ID aLayer, const wxString& aItemUuid )
{
    std::string layer;

    if( aLayer != UNDEFINED_LAYER && IsCopperLayer( aLayer ) )
        layer = BOARD::GetStandardLayerName( aLayer ).ToStdString( wxConvUTF8 );

    probeAt( pcbIUScale.IUTomm( aPos.x ), pcbIUScale.IUTomm( aPos.y ), layer,
             aItemUuid.ToStdString( wxConvUTF8 ) );
}


void PANEL_POINT_PROBE::probeAt( double aXmm, double aYmm, const std::string& aLayer, const std::string& aItem )
{
    json rq = json::object();
    rq["kind"] = "point_probe";
    rq["x"] = std::round( aXmm * 1e4 ) / 1e4;
    rq["y"] = std::round( aYmm * 1e4 ) / 1e4;
    rq["profile"] = true;
    rq["auto"] = true;

    if( !aLayer.empty() )
        rq["layer"] = aLayer;

    if( !aItem.empty() )
        rq["item"] = aItem;

    if( m_running )
    {
        m_queued = rq;   // the latest wins
        return;
    }

    startJob( rq );
}


void PANEL_POINT_PROBE::startJob( const json& aRequest )
{
    BOARD* board = m_frame ? m_frame->GetBoard() : nullptr;

    if( !board || m_detached )
        return;

    m_request = aRequest;
    m_queued = json();
    m_discard = false;

    // the board is read here, on the main thread; the probe is solved on the worker on that copy
    std::shared_ptr<ANALYSIS::PHYSICS> phys;

    try
    {
        phys = std::shared_ptr<ANALYSIS::PHYSICS>( ANALYSIS::ReadBoard( board ).release() );
    }
    catch( const std::exception& e )
    {
        *m_result = json{ { "error", e.what() } };
        m_hasProbe = true;
        m_probe = PROBE();
        m_probe.answer = *m_result;
        showProbe();
        return;
    }

    // the worker's copy never reaches back into the BOARD, which the person may be editing meanwhile: the item is
    // found from the point and its layer instead of its uuid (point_probe.cpp works without the board)
    phys->board = nullptr;

    m_result = std::make_shared<json>();
    std::shared_ptr<json> result = m_result;
    json                  req = aRequest;
    req.erase( "item" );

    m_running = true;
    fillHeader( json(), true );

    m_job = std::async( std::launch::async,
                        [this, phys, result, req]()
                        {
                            try
                            {
                                *result = ANALYSIS::RunAnalysisJson( *phys, req );
                            }
                            catch( const std::exception& e )
                            {
                                *result = json{ { "error", e.what() } };
                            }

                            m_running = false;
                        } );

    m_poll.Start( 60 );
}


void PANEL_POINT_PROBE::onPoll( wxTimerEvent& aEvent )
{
    if( m_running )
        return;

    m_poll.Stop();

    if( m_job.valid() )
        m_job.get();

    if( m_discard )
    {
        m_discard = false;
        showProbe();
        return;
    }

    json answer = m_result ? *m_result : json();

    // a kind that reads the BOARD itself is answered by the BOARD overload only: ask it here, where the board may
    // be read
    if( answer.is_object() && answer.contains( "error" ) && answer["error"].is_string()
        && answer["error"].get<std::string>().rfind( "Unknown analysis", 0 ) == 0 && m_frame->GetBoard() )
    {
        answer = ANALYSIS::RunAnalysisJson( m_frame->GetBoard(), m_request );
    }

    m_hasProbe = true;
    m_probe = PROBE();
    m_probe.answer = answer;
    m_probe.label = probeLabel( answer );

    const json& at = answer.is_object() && answer.contains( "at" ) ? answer["at"] : json();

    if( !num( at, "x", m_probe.x ) )
        m_probe.x = m_request.value( "x", 0.0 );

    if( !num( at, "y", m_probe.y ) )
        m_probe.y = m_request.value( "y", 0.0 );

    // a fresh probe is shown, not a pinned one
    for( long i = m_pins->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED ); i >= 0;
         i = m_pins->GetNextItem( i, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED ) )
    {
        m_pins->SetItemState( i, 0, wxLIST_STATE_SELECTED );
    }

    showProbe();
    refreshOverlay();

    if( m_queued.is_object() )
        startJob( m_queued );
}


void PANEL_POINT_PROBE::ClearProbe()
{
    m_hasProbe = false;
    m_probe = PROBE();
    m_queued = json();
    showProbe();
    refreshOverlay();
}


void PANEL_POINT_PROBE::BoardChanged()
{
    if( m_running )
    {
        m_discard = true;

        if( m_job.valid() )
            m_job.wait();
    }

    m_queued = json();
    m_hasProbe = false;
    m_probe = PROBE();
    m_pinned.clear();
    updatePinList();
    showProbe();
    refreshOverlay();
}


wxString PANEL_POINT_PROBE::valueText( const json& aValue )
{
    if( aValue.is_number() )
        return fmtNum( aValue.get<double>() );

    if( aValue.is_string() )
        return u8( aValue.get<std::string>() );

    if( aValue.is_boolean() )
        return aValue.get<bool>() ? _( "yes" ) : _( "no" );

    if( aValue.is_null() )
        return wxEmptyString;

    return u8( aValue.dump() );
}


wxString PANEL_POINT_PROBE::groupTitle( const std::string& aGroup )
{
    if( aGroup == "where" )
        return _( "Where" );
    if( aGroup == "stackup" )
        return _( "Stackup here" );
    if( aGroup == "line" )
        return _( "Line" );
    if( aGroup == "dc" )
        return _( "DC" );
    if( aGroup == "states" )
        return _( "Possible states" );
    if( aGroup == "thermal" )
        return _( "Thermal" );
    if( aGroup == "si" )
        return _( "Signal" );

    wxString g = u8( aGroup );

    return g.Left( 1 ).Upper() + g.Mid( 1 );
}


wxString PANEL_POINT_PROBE::probeLabel( const json& aAnswer )
{
    if( !aAnswer.is_object() || aAnswer.contains( "error" ) )
        return wxEmptyString;

    const json& item = aAnswer.contains( "item" ) ? aAnswer["item"] : json();
    const json& net = aAnswer.contains( "net" ) ? aAnswer["net"] : json();
    const json& at = aAnswer.contains( "at" ) ? aAnswer["at"] : json();
    wxString    label = u8( str( item, "type" ) );
    std::string ref = str( item, "ref" ), pad = str( item, "pad" );

    if( !ref.empty() )
        label << wxS( " " ) << u8( ref ) << ( pad.empty() ? wxString() : wxS( "." ) + u8( pad ) );

    std::string netName = str( net, "name" );

    if( netName.empty() )
        netName = str( item, "net" );

    if( !netName.empty() )
        label << wxS( "  " ) << u8( netName );

    std::string layer = str( at, "layer" );

    if( !layer.empty() )
        label << wxS( "  " ) << u8( layer );

    return label.Strip( wxString::both );
}


void PANEL_POINT_PROBE::fillHeader( const json& aAnswer, bool aSolving )
{
    if( aSolving )
    {
        m_status->SetLabel( _( "Solving…" ) );
        Layout();
        return;
    }

    m_status->SetLabel( wxEmptyString );
    m_title->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT ) );

    if( !aAnswer.is_object() || aAnswer.empty() )
    {
        m_title->SetLabel( _( "Right-click the board and choose Analyze Point." ) );
        m_title->SetFont( KIUI::GetControlFont( this ) );
    }
    else if( aAnswer.contains( "error" ) )
    {
        m_title->SetLabel( u8( str( aAnswer, "error" ) ) );
        m_title->SetFont( KIUI::GetControlFont( this ) );
        m_title->SetForegroundColour( wxColour( 0xD2, 0x18, 0x1C ) );
    }
    else
    {
        wxString    label = probeLabel( aAnswer );
        const json& at = aAnswer.contains( "at" ) ? aAnswer["at"] : json();
        double      x, y;

        if( num( at, "x", x ) && num( at, "y", y ) )
            label << wxString::Format( wxS( "  (%s, %s) mm" ), fmtNum( x ), fmtNum( y ) );

        m_title->SetLabel( label );
        m_title->SetFont( KIUI::GetControlFont( this ).Bold() );
    }

    m_pinButton->Enable( m_hasProbe && aAnswer.is_object() && !aAnswer.contains( "error" ) && !aAnswer.empty() );
    m_clearButton->Enable( m_hasProbe );
    m_unpinButton->Enable( m_pins->GetSelectedItemCount() > 0 );
    Layout();
}


void PANEL_POINT_PROBE::addGroupRow( const wxString& aTitle )
{
    int row = m_grid->GetNumberRows();
    m_grid->AppendRows( 1 );
    m_grid->SetCellValue( row, COL_NAME, aTitle );
    m_grid->SetCellSize( row, COL_NAME, 1, COL_COUNT );
    m_grid->SetCellFont( row, COL_NAME, KIUI::GetControlFont( this ).Bold() );
    m_grid->SetCellBackgroundColour( row, COL_NAME, wxColour( 0xF4, 0xF4, 0xF5 ) );
    m_grid->SetCellTextColour( row, COL_NAME, wxColour( 0x11, 0x11, 0x13 ) );
    m_rowTips.push_back( wxEmptyString );
}


void PANEL_POINT_PROBE::addValueRow( const wxString& aName, const wxString& aValue, const wxString& aUnit,
                                     const wxString& aSource, const wxString& aTip, bool aEstimated )
{
    int row = m_grid->GetNumberRows();
    m_grid->AppendRows( 1 );
    m_grid->SetCellValue( row, COL_NAME, aName );
    m_grid->SetCellValue( row, COL_VALUE, ( aEstimated && !aValue.IsEmpty() ? wxS( "~" ) : wxString() ) + aValue );
    m_grid->SetCellValue( row, COL_UNIT, aUnit );
    m_grid->SetCellValue( row, COL_SOURCE, aSource );
    m_grid->SetCellAlignment( row, COL_VALUE, wxALIGN_RIGHT, wxALIGN_CENTER );

    if( aEstimated )
        m_grid->SetCellTextColour( row, COL_SOURCE, wxColour( 0x71, 0x71, 0x7a ) );

    m_rowTips.push_back( aTip );
}


void PANEL_POINT_PROBE::fillGrid( const json& aAnswer )
{
    m_grid->BeginBatch();
    m_grid->ClearRows();
    m_rowTips.clear();
    m_grid->SetColLabelValue( COL_VALUE, _( "Value" ) );
    m_grid->SetColLabelValue( COL_SOURCE, _( "Source" ) );

    if( aAnswer.is_object() && aAnswer.contains( "values" ) && aAnswer["values"].is_array() )
    {
        // the sections in the spec's order, then any other in the order the answer gives them
        std::vector<std::string> groups = { "where", "stackup", "line", "dc", "states", "thermal", "si" };

        for( const json& v : aAnswer["values"] )
        {
            std::string g = str( v, "group" );

            if( std::find( groups.begin(), groups.end(), g ) == groups.end() )
                groups.push_back( g );
        }

        for( const std::string& g : groups )
        {
            bool titled = false;

            for( const json& v : aAnswer["values"] )
            {
                if( !v.is_object() || str( v, "group" ) != g )
                    continue;

                if( !titled )
                {
                    addGroupRow( groupTitle( g ) );
                    titled = true;
                }

                bool     est = v.value( "estimated", false );
                wxString from = u8( str( v, "from" ) );
                wxString tip = from;
                std::string note = str( v, "note" );

                if( est )
                    tip = _( "Estimated" ) + ( from.IsEmpty() ? wxString() : wxS( ": " ) + from );

                if( !note.empty() )
                    tip << ( tip.IsEmpty() ? wxString() : wxS( "\n" ) ) << u8( note );

                addValueRow( u8( str( v, "name" ) ), valueText( v.contains( "value" ) ? v["value"] : json() ),
                             u8( str( v, "unit" ) ), from, tip, est );
            }
        }
    }

    // what the engine assumed and noted, under the rows
    std::vector<wxString> notes;

    for( const char* key : { "assumed", "notes" } )
    {
        if( aAnswer.is_object() && aAnswer.contains( key ) && aAnswer[key].is_array() )
        {
            for( const json& n : aAnswer[key] )
                notes.push_back( n.is_string() ? u8( n.get<std::string>() ) : u8( n.dump() ) );
        }
    }

    if( !notes.empty() )
    {
        addGroupRow( _( "Notes" ) );

        for( const wxString& n : notes )
        {
            int row = m_grid->GetNumberRows();
            m_grid->AppendRows( 1 );
            m_grid->SetCellValue( row, COL_NAME, n );
            m_grid->SetCellSize( row, COL_NAME, 1, COL_COUNT );
            m_grid->SetCellTextColour( row, COL_NAME, wxColour( 0x52, 0x52, 0x5b ) );
            m_rowTips.push_back( n );
        }
    }

    m_grid->EndBatch();
    fitColumns( m_grid, m_grid->GetSize().x - FromDIP( 18 ) );
}


void PANEL_POINT_PROBE::showProbe()
{
    const PROBE* shown = nullptr;
    int          selected = m_pins->GetSelectedItemCount();

    if( selected == 2 )
    {
        long a = m_pins->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );
        long b = m_pins->GetNextItem( a, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );

        if( a >= 0 && b >= 0 && b < (long) m_pinned.size() )
        {
            showCompare( m_pinned[a], m_pinned[b] );
            return;
        }
    }

    if( selected == 1 )
    {
        long a = m_pins->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );

        if( a >= 0 && a < (long) m_pinned.size() )
            shown = &m_pinned[a];
    }

    if( !shown && m_hasProbe )
        shown = &m_probe;

    json answer = shown ? shown->answer : json();

    fillHeader( answer, false );

    if( m_running )
        fillHeader( json(), true );

    fillGrid( answer );

    if( answer.is_object() && answer.contains( "profile" ) )
        m_plot->Set( answer["profile"] );
    else
    {
        wxString why = shown ? _( "No profile along a path at this point" ) : _( "No profile" );

        if( answer.is_object() && answer.contains( "notes" ) && answer["notes"].is_array() )
        {
            for( const json& n : answer["notes"] )
            {
                if( n.is_string() && n.get<std::string>().rfind( "No profile", 0 ) == 0 )
                {
                    why = wxString::FromUTF8( n.get<std::string>() );
                    break;
                }
            }
        }

        m_plot->Clear( why );
    }
}


void PANEL_POINT_PROBE::showCompare( const PROBE& aA, const PROBE& aB )
{
    m_title->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT ) );
    m_title->SetFont( KIUI::GetControlFont( this ).Bold() );
    m_title->SetLabel( wxString::Format( _( "Compare: %s  and  %s" ), aA.label, aB.label ) );
    m_pinButton->Enable( false );
    m_unpinButton->Enable( true );
    Layout();

    m_grid->BeginBatch();
    m_grid->ClearRows();
    m_rowTips.clear();
    m_grid->SetColLabelValue( COL_VALUE, _( "A → B" ) );
    m_grid->SetColLabelValue( COL_SOURCE, _( "Delta (B − A)" ) );

    const json& va = aA.answer.value( "values", json::array() );
    const json& vb = aB.answer.value( "values", json::array() );
    std::string lastGroup = "\x01";

    for( const json& a : va )
    {
        if( !a.is_object() )
            continue;

        std::string g = str( a, "group" ), name = str( a, "name" );
        const json* b = nullptr;

        for( const json& c : vb )
        {
            if( c.is_object() && str( c, "group" ) == g && str( c, "name" ) == name )
            {
                b = &c;
                break;
            }
        }

        if( !b )
            continue;

        if( g != lastGroup )
        {
            addGroupRow( groupTitle( g ) );
            lastGroup = g;
        }

        bool     est = a.value( "estimated", false ) || b->value( "estimated", false );
        wxString va_ = valueText( a.contains( "value" ) ? a["value"] : json() );
        wxString vb_ = valueText( b->contains( "value" ) ? ( *b )["value"] : json() );
        wxString delta;

        if( a.contains( "value" ) && a["value"].is_number() && b->contains( "value" ) && ( *b )["value"].is_number() )
        {
            double d = ( *b )["value"].get<double>() - a["value"].get<double>();
            delta = ( d > 0 ? wxS( "+" ) : wxString() ) + fmtNum( d );
        }

        addValueRow( u8( name ), va_ + wxS( " → " ) + vb_, u8( str( a, "unit" ) ), delta,
                     u8( str( a, "from" ) ) + wxS( " / " ) + u8( str( *b, "from" ) ), est );
    }

    m_grid->EndBatch();
    fitColumns( m_grid, m_grid->GetSize().x - FromDIP( 18 ) );
    m_plot->Clear( _( "Select one probe to see its profile" ) );
}


void PANEL_POINT_PROBE::updatePinList()
{
    m_pins->DeleteAllItems();

    for( size_t i = 0; i < m_pinned.size(); i++ )
    {
        const PROBE& p = m_pinned[i];
        const json&  dc = p.answer.value( "dc", json::object() );
        const json&  th = p.answer.value( "thermal", json::object() );
        double       v, t;
        wxString     label = wxString::Format( wxS( "%c  " ), (char) ( 'A' + std::min<size_t>( i, 25 ) ) ) + p.label;

        long row = m_pins->InsertItem( (long) i, label );
        m_pins->SetItem( row, 1, num( dc, "volts", v ) ? fmtNum( v ) + wxS( " V" ) : wxString() );
        m_pins->SetItem( row, 2, num( th, "temp_c", t ) ? fmtNum( t ) + wxS( " °C" ) : wxString() );
    }

    m_unpinButton->Enable( m_pins->GetSelectedItemCount() > 0 );
}


void PANEL_POINT_PROBE::pinCurrent()
{
    if( !m_hasProbe || !m_probe.answer.is_object() || m_probe.answer.contains( "error" ) )
        return;

    m_pinned.push_back( m_probe );
    updatePinList();
    refreshOverlay();
}


void PANEL_POINT_PROBE::onPinSelection()
{
    showProbe();
}


void PANEL_POINT_PROBE::refreshOverlay()
{
    if( m_detached || !m_frame || !m_frame->GetCanvas() )
        return;

    KIGFX::VIEW* view = m_frame->GetCanvas()->GetView();

    if( m_overlayInView )
    {
        view->Remove( &m_overlay );
        m_overlayInView = false;
    }

    m_overlay.Clear();

    std::vector<ANALYSIS_OVERLAY::PIN> pins;
    std::vector<ANALYSIS_OVERLAY::SEG> segs;
    const KIGFX::COLOR4D               mark( 1, 0.85, 0.1, 1 );      // the analysis overlay's selection colour
    const KIGFX::COLOR4D               path( 0.9, 0.9, 0.9, 0.85 );  // a thin outline, no glow
    const KIGFX::COLOR4D               pinned( 0.75, 0.75, 0.75, 0.9 );

    for( const PROBE& p : m_pinned )
        pins.push_back( { p.x, p.y, 0.4, 0, pinned, true } );

    bool hasProbe = m_hasProbe && m_probe.answer.is_object() && !m_probe.answer.contains( "error" );

    if( hasProbe )
    {
        const json& profile = m_probe.answer.value( "profile", json::object() );

        if( profile.is_object() && profile.contains( "path" ) && profile["path"].is_array() )
        {
            const json& pts = profile["path"];

            for( size_t k = 1; k < pts.size(); k++ )
            {
                const json& a = pts[k - 1];
                const json& b = pts[k];

                if( a.is_array() && b.is_array() && a.size() >= 2 && b.size() >= 2 && a[0].is_number()
                    && a[1].is_number() && b[0].is_number() && b[1].is_number() )
                {
                    segs.push_back( { a[0].get<double>(), a[1].get<double>(), b[0].get<double>(),
                                      b[1].get<double>(), 0, path } );
                }
            }
        }

        // the crosshair at the probed point
        const double arm = 0.8;   // mm
        segs.push_back( { m_probe.x - arm, m_probe.y, m_probe.x + arm, m_probe.y, 0, mark } );
        segs.push_back( { m_probe.x, m_probe.y - arm, m_probe.x, m_probe.y + arm, 0, mark } );
    }

    if( !pins.empty() || !segs.empty() )
    {
        m_overlay.SetPins( std::move( pins ), std::move( segs ) );

        if( hasProbe )
            m_overlay.SetSelected( true, m_probe.x, m_probe.y );

        view->Add( &m_overlay );
        m_overlayInView = true;
    }

    m_frame->GetCanvas()->Refresh();
}


void PANEL_POINT_PROBE::reprobeAlongPath( double aS )
{
    if( !m_hasProbe || !m_probe.answer.is_object() || m_pins->GetSelectedItemCount() > 0 )
        return;

    const json& profile = m_probe.answer.value( "profile", json::object() );

    if( !profile.is_object() || !profile.contains( "path" ) || !profile["path"].is_array()
        || !profile.contains( "s_mm" ) || !profile["s_mm"].is_array() || profile["s_mm"].size() < 2 )
    {
        return;
    }

    std::vector<std::pair<double, double>> pts;

    for( const json& p : profile["path"] )
    {
        if( p.is_array() && p.size() >= 2 && p[0].is_number() && p[1].is_number() )
            pts.emplace_back( p[0].get<double>(), p[1].get<double>() );
    }

    if( pts.size() < 2 )
        return;

    const json& sv = profile["s_mm"];
    double      s0 = sv.front().is_number() ? sv.front().get<double>() : 0;
    double      s1 = sv.back().is_number() ? sv.back().get<double>() : 0;

    if( !( s1 > s0 ) )
        return;

    // the distance along the drawn path in proportion to the profile's distance
    double total = 0;

    for( size_t k = 1; k < pts.size(); k++ )
        total += std::hypot( pts[k].first - pts[k - 1].first, pts[k].second - pts[k - 1].second );

    double want = std::clamp( ( aS - s0 ) / ( s1 - s0 ), 0.0, 1.0 ) * total;
    double x = pts.back().first, y = pts.back().second;

    for( size_t k = 1; k < pts.size(); k++ )
    {
        double len = std::hypot( pts[k].first - pts[k - 1].first, pts[k].second - pts[k - 1].second );

        if( want <= len || k + 1 == pts.size() )
        {
            double f = len > 0 ? std::clamp( want / len, 0.0, 1.0 ) : 0;
            x = pts[k - 1].first + f * ( pts[k].first - pts[k - 1].first );
            y = pts[k - 1].second + f * ( pts[k].second - pts[k - 1].second );
            break;
        }

        want -= len;
    }

    // the layer of the nearest profile sample, when the profile says
    std::string layer;

    if( profile.contains( "layers" ) && profile["layers"].is_array() )
    {
        size_t best = 0;
        double bestD = INFINITY;

        for( size_t k = 0; k < sv.size(); k++ )
        {
            if( sv[k].is_number() && std::fabs( sv[k].get<double>() - aS ) < bestD )
            {
                bestD = std::fabs( sv[k].get<double>() - aS );
                best = k;
            }
        }

        if( best < profile["layers"].size() && profile["layers"][best].is_string() )
            layer = profile["layers"][best].get<std::string>();
    }

    // the net carries on: the same net, a new point on it
    probeAt( x, y, layer, std::string() );
}
