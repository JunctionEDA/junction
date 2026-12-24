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
#include <netinfo.h>
#include <project.h>
#include "analysis_json.h"
#include "si_common.h"
#include "heat_inputs_panel.h"
#include <pcb_edit_frame.h>
#include <pcb_draw_panel_gal.h>
#include <view/view.h>
#include <widgets/html_window.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/combobox.h>
#include <wx/dcbuffer.h>
#include <wx/dir.h>
#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/listctrl.h>
#include <wx/notebook.h>
#include <wx/dcgraph.h>
#include <wx/graphics.h>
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

struct AC_SAVED
{
    wxString net, load;
    double   target = 0, ripple = 5, step = 1, fmax = 100, vrmR = 5, vrmL = 30;
    bool     suggest = true;
} s_ac;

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


/// A waveform (volts against ns, every series, the thresholds) or an eye (the density with the mask): the web
/// editor's wavePlotSvg / xtalkPlotSvg / eyePlotSvg, drawn natively.
class SI_PLOT_PANEL : public wxPanel
{
public:
    struct SERIES
    {
        std::string         name;
        std::vector<double> v;
        bool                dashed = false;
    };

    SI_PLOT_PANEL( wxWindow* aParent, int aHeight ) :
            wxPanel( aParent, wxID_ANY, wxDefaultPosition, wxSize( -1, aHeight ) )
    {
        SetBackgroundStyle( wxBG_STYLE_PAINT );
        Bind( wxEVT_PAINT, &SI_PLOT_PANEL::onPaint, this );
        Bind( wxEVT_SIZE, [this]( wxSizeEvent& e ) { Refresh(); e.Skip(); } );
    }

    void Clear( const wxString& aMessage )
    {
        m_kind = NONE;
        m_message = aMessage;
        Refresh();
    }

    void SetWave( std::vector<double> aT, std::vector<SERIES> aSeries, double aVih, double aVil, double aVdd,
                  const std::string& aTitle, const std::string& aYUnit, const std::string& aVihName = "VIH",
                  const std::string& aVilName = "VIL" )
    {
        m_kind = WAVE;
        m_t = std::move( aT );
        m_series = std::move( aSeries );
        m_vih = aVih;
        m_vil = aVil;
        m_vdd = aVdd;
        m_title = aTitle;
        m_yUnit = aYUnit;
        m_vihName = aVihName;
        m_vilName = aVilName;
        Refresh();
    }

    /// |Z| against frequency, log-log, with the target up to aFmax and the curve after the suggested capacitors.
    void SetImpedance( std::vector<double> aF, std::vector<double> aZ, std::vector<double> aZAfter, double aTarget,
                       double aFmax, const std::string& aTitle )
    {
        m_kind = LOGZ;
        m_t = std::move( aF );
        m_series = { { "z", std::move( aZ ), false } };

        if( !aZAfter.empty() )
            m_series.push_back( { "after", std::move( aZAfter ), true } );

        m_vih = aTarget;
        m_vdd = aFmax;
        m_title = aTitle;
        Refresh();
    }

    /// What the eye's picture names and marks besides the density (from the channel answer).
    struct EYE_INFO
    {
        std::string subtitle;
        double      uiPs = 1, offsetMv = 0, heightMv = 0, heightAtBerMv = 0, widthUi = 0, widthAtBerUi = 0;
        double      levelMv[2] = { 0, 0 }, marginMv = 0, marginUi = 0;
        bool        differential = false;
    };

    void SetEye( int aNx, int aNy, double aV0, double aV1, std::vector<double> aCounts, double aCentreUi,
                 double aHalfW, double aHalfH, bool aPass, const std::string& aTitle, const EYE_INFO& aInfo )
    {
        m_kind = EYE;
        m_nx = aNx;
        m_ny = aNy;
        m_v0 = aV0;
        m_v1 = aV1;
        m_counts = std::move( aCounts );
        m_centre = aCentreUi;
        m_hw = aHalfW;
        m_hh = aHalfH;
        m_pass = aPass;
        m_title = aTitle;
        m_eyeInfo = aInfo;
        Refresh();
    }

private:
    enum KIND { NONE, WAVE, EYE, LOGZ };

    static double tick( double span )
    {
        double raw = span / 8;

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

    static wxString label( double v, int aDecimals )
    {
        return wxString::FromUTF8( Js( JsRound( v * std::pow( 10.0, aDecimals ) ) / std::pow( 10.0, aDecimals ) ) );
    }

    void onPaint( wxPaintEvent& )
    {
        wxAutoBufferedPaintDC dc( this );
        wxSize                sz = GetClientSize();
        bool                  dark = wxSystemSettings::GetAppearance().IsDark();
        wxColour              bg = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW );
        wxColour              text = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT );
        wxColour              grid = dark ? wxColour( 70, 70, 70 ) : wxColour( 208, 208, 208 );

        dc.SetBackground( wxBrush( bg ) );
        dc.Clear();

        std::unique_ptr<wxGraphicsContext> gc( wxGraphicsContext::Create( dc ) );

        if( !gc )
            return;

        wxFont font = GetFont();
        font.SetPointSize( std::max( 7, font.GetPointSize() - 1 ) );
        gc->SetFont( font, text );

        if( m_kind == NONE )
        {
            double w, h;
            gc->GetTextExtent( m_message, &w, &h );
            gc->DrawText( m_message, ( sz.x - w ) / 2, ( sz.y - h ) / 2 );
            return;
        }

        double W = sz.x, H = sz.y, ml = FromDIP( m_kind == LOGZ ? 66 : 50 ), mr = FromDIP( 14 ), mt = FromDIP( 22 ), mb = FromDIP( 30 );

        if( W - ml - mr < 20 || H - mt - mb < 20 )
            return;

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

        if( m_kind == LOGZ )
        {
            // pdn-ac.ts pdnPlotSvg
            double zmin = m_vih, zmax = m_vih;

            for( const SERIES& sr : m_series )
            {
                for( double v : sr.v )
                {
                    zmin = std::min( zmin, v );
                    zmax = std::max( zmax, v );
                }
            }

            double lo = std::floor( std::log10( std::max( 1e-5, zmin ) ) ), hi = std::ceil( std::log10( zmax ) );
            double f0 = std::log10( m_t.empty() ? 1e4 : m_t.front() ), f1 = std::log10( m_t.empty() ? 1e9 : m_t.back() );
            auto   X = [&]( double f ) { return ml + ( std::log10( f ) - f0 ) / ( f1 - f0 ? f1 - f0 : 1 ) * ( W - ml - mr ); };
            auto   Y = [&]( double z )
            { return mt + ( hi - std::log10( std::max( z, 1e-9 ) ) ) / ( hi - lo ? hi - lo : 1 ) * ( H - mt - mb ); };
            auto unit = []( double f ) -> std::string
            {
                return f >= 1e9 ? Js( f / 1e9 ) + "G" : f >= 1e6 ? Js( f / 1e6 ) + "M" : f >= 1e3 ? Js( f / 1e3 ) + "k" : Js( f );
            };

            gc->SetPen( wxPen( grid, 1 ) );

            for( double e = std::ceil( f0 ); e <= f1; e++ )
            {
                double x = X( std::pow( 10, e ) );
                line( x, mt, x, H - mb );
                textAt( wxString::FromUTF8( unit( std::pow( 10, e ) ) + "Hz" ), x, H - mb + FromDIP( 15 ), 1, text );
            }

            for( double e = lo; e <= hi; e++ )
            {
                double y = Y( std::pow( 10, e ) ), v = std::pow( 10, e );
                char   buf[32];
                std::snprintf( buf, sizeof buf, "%.1g", v );
                line( ml, y, W - mr, y );
                textAt( wxString::FromUTF8( ( v >= 1 ? Js( v ) : std::string( buf ) ) + " Ω" ), ml - 6, y + 4, 2, text );
            }

            wxColour red( 197, 48, 48 ), blue( 0x2b, 0x6c, 0xb0 ), green( 0x2f, 0x85, 0x5a );
            gc->SetPen( wxPen( red, 1.5, wxPENSTYLE_LONG_DASH ) );
            line( ml, Y( m_vih ), X( m_vdd ), Y( m_vih ) );
            textAt( wxString::FromUTF8( "target " + Js( m_vih ) + " Ω" ), X( m_vdd ) - 4, Y( m_vih ) - 6, 2, red );
            gc->Clip( ml, mt - 2, W - ml - mr, H - mt - mb + 4 );

            for( size_t i = 0; i < m_series.size(); i++ )
            {
                wxGraphicsPath p = gc->CreatePath();

                for( size_t k = 0; k < m_series[i].v.size() && k < m_t.size(); k++ )
                {
                    if( k == 0 )
                        p.MoveToPoint( X( m_t[k] ), Y( m_series[i].v[k] ) );
                    else
                        p.AddLineToPoint( X( m_t[k] ), Y( m_series[i].v[k] ) );
                }

                gc->SetPen( wxPen( i ? green : blue, 2, i ? wxPENSTYLE_SHORT_DASH : wxPENSTYLE_SOLID ) );
                gc->StrokePath( p );
            }

            gc->ResetClip();
            textAt( wxString::FromUTF8( m_title ), ml + 8, mt + 14, 0, blue );

            if( m_series.size() > 1 )
                textAt( _( "with the suggested capacitors" ), ml + 8, mt + 30, 0, green );

            return;
        }

        if( m_kind == WAVE )
        {
            // the web editor's palette
            static const unsigned RGB[] = { 0x2b6cb0, 0xc05621, 0x2f855a, 0x6b46c1, 0xb83280, 0x2c7a7b, 0x975a16 };
            auto pal = []( size_t i )
            {
                unsigned c = RGB[i % 7];
                return wxColour( ( c >> 16 ) & 255, ( c >> 8 ) & 255, c & 255 );
            };

            double lo = -0.1 * m_vdd, hi = 1.1 * m_vdd;

            for( const SERIES& s : m_series )
            {
                for( double v : s.v )
                {
                    if( std::isfinite( v ) )
                    {
                        lo = std::min( lo, v );
                        hi = std::max( hi, v );
                    }
                }
            }

            double t0 = m_t.empty() ? 0 : m_t.front(), t1 = m_t.empty() ? 1 : m_t.back();
            auto   X = [&]( double t ) { return ml + ( t - t0 ) / ( t1 - t0 ? t1 - t0 : 1 ) * ( W - ml - mr ); };
            auto   Y = [&]( double v ) { return mt + ( hi - v ) / ( hi - lo ? hi - lo : 1 ) * ( H - mt - mb ); };

            gc->SetPen( wxPen( grid, 1 ) );
            double dx = tick( t1 - t0 );

            for( double x = std::ceil( t0 / dx ) * dx; x <= t1 + 1e-9; x += dx )
            {
                line( X( x ), mt, X( x ), H - mb );
                textAt( label( x, 3 ), X( x ), H - mb + FromDIP( 14 ), 1, text );
            }

            double dy = tick( hi - lo );

            for( double y = std::ceil( lo / dy ) * dy; y <= hi + 1e-9; y += dy )
            {
                gc->SetPen( wxPen( grid, 1 ) );
                line( ml, Y( y ), W - mr, Y( y ) );
                textAt( label( y, 2 ), ml - 6, Y( y ) + 4, 2, text );
            }

            textAt( wxS( "ns" ), ( W + ml ) / 2, H - 4, 1, text );
            textAt( wxString::FromUTF8( m_yUnit ), 8, mt - 6, 0, text );

            wxColour red( 197, 48, 48 );
            wxPen    dash( red, 1, wxPENSTYLE_SHORT_DASH );

            for( auto [v, name] : { std::make_pair( m_vih, m_vihName ), std::make_pair( m_vil, m_vilName ) } )
            {
                gc->SetPen( dash );
                line( ml, Y( v ), W - mr, Y( v ) );
                textAt( wxString::FromUTF8( name + " " + Js( JsRound( v * 1000 ) / 1000 ) ), W - mr - 4, Y( v ) - 4, 2, red );
            }

            gc->Clip( ml, mt - 2, W - ml - mr, H - mt - mb + 4 );

            for( size_t i = 0; i < m_series.size(); i++ )
            {
                const SERIES&  s = m_series[i];
                wxGraphicsPath p = gc->CreatePath();
                bool           first = true;

                for( size_t k = 0; k < s.v.size() && k < m_t.size(); k++ )
                {
                    if( !std::isfinite( s.v[k] ) )
                        continue;

                    if( first )
                        p.MoveToPoint( X( m_t[k] ), Y( s.v[k] ) );
                    else
                        p.AddLineToPoint( X( m_t[k] ), Y( s.v[k] ) );

                    first = false;
                }

                gc->SetPen( wxPen( pal( i ), s.dashed ? 1.3 : 1.8, s.dashed ? wxPENSTYLE_SHORT_DASH : wxPENSTYLE_SOLID ) );
                gc->StrokePath( p );
            }

            gc->ResetClip();

            double x = ml + 8;

            for( size_t i = 0; i < m_series.size(); i++ )
            {
                wxString n = wxString::FromUTF8( m_series[i].name );
                double   w, h;
                gc->GetTextExtent( n, &w, &h );
                textAt( n, x, mt - 6, 0, pal( i ) );
                x += w + 16;
            }

            if( !m_title.empty() )
                textAt( wxString::FromUTF8( m_title ), W - mr, mt - 6, 2, text );

            return;
        }

        // the eye the way KiCad's simulator and a sampling scope draw one (si-channel.ts eyePlotSvg): the plot's grid
        // in 1-2-5 steps, the persistence of every bit's trace in one colour, the reference level dashed, the mask as a
        // red keep-out, thin markers for the eye's height and width; the net and the figures in two lines over the plot
        const EYE_INFO& e = m_eyeInfo;
        wxColour  muted = dark ? wxColour( 160, 160, 160 ) : wxColour( 102, 102, 102 );
        wxColour  frame = dark ? wxColour( 110, 110, 110 ) : wxColour( 160, 160, 160 );
        wxColour  trace = dark ? wxColour( 0x63, 0xb3, 0xed ) : wxColour( 0x2b, 0x6c, 0xb0 );
        wxColour  red( 0xc5, 0x30, 0x30 ), green( 0x2f, 0x85, 0x5a );

        ml = FromDIP( 56 );
        mr = FromDIP( 16 );
        mt = FromDIP( 46 );
        mb = FromDIP( 38 );

        if( W - ml - mr < 40 || H - mt - mb < 40 )
            return;

        double pw = W - ml - mr, ph = H - mt - mb;
        // a differential eye is drawn round 0 V (the pulse response gives levels from 0 up)
        double off = e.differential ? -( e.levelMv[0] + e.levelMv[1] ) / 2000 : e.offsetMv / 1000;
        double v0 = m_v0 + off, v1 = m_v1 + off;
        auto   X = [&]( double ui ) { return ml + ui / 2 * pw; };
        auto   Y = [&]( double v ) { return mt + ph - ( v - v0 ) / ( v1 - v0 ? v1 - v0 : 1 ) * ph; };
        auto   niceStep = []( double span, int n )
        {
            double raw = span / std::max( 1, n );

            if( !( raw > 0 ) )
                return 1.0;

            double p10 = std::pow( 10.0, std::floor( std::log10( raw ) ) );

            for( double m : { 1.0, 2.0, 2.5, 5.0, 10.0 } )
                if( m * p10 >= raw )
                    return m * p10;

            return 10 * p10;
        };
        auto decimals = []( double st )
        {
            return std::max( 0, std::min( 3, (int) -std::floor( std::log10( st ) + 1e-9 )
                                                    + ( std::fmod( st, std::pow( 10.0, std::floor( std::log10( st ) ) ) ) > 1e-12 ? 1 : 0 ) ) );
        };

        // the grid and its numbers: ps from the bit's centre, volts
        double ts = niceStep( 2 * e.uiPs, 8 ), vs = niceStep( v1 - v0, 7 );
        gc->SetPen( wxPen( grid, 1 ) );

        for( double t = std::ceil( -e.uiPs / ts - 1e-9 ) * ts; t <= e.uiPs + 1e-9; t += ts )
        {
            double x = X( 1 + t / e.uiPs );
            line( x, mt, x, mt + ph );
            textAt( wxString::Format( wxS( "%.*f" ), decimals( ts ), std::abs( t ) < 1e-9 ? 0.0 : t ), x,
                    mt + ph + FromDIP( 15 ), 1, text );
            gc->SetPen( wxPen( grid, 1 ) );
        }

        for( double v = std::ceil( v0 / vs - 1e-9 ) * vs; v <= v1 + 1e-9; v += vs )
        {
            line( ml, Y( v ), ml + pw, Y( v ) );
            textAt( wxString::Format( wxS( "%.*f" ), decimals( vs ), std::abs( v ) < 1e-9 ? 0.0 : v ), ml - FromDIP( 6 ),
                    Y( v ) + FromDIP( 4 ), 2, text );
            gc->SetPen( wxPen( grid, 1 ) );
        }

        textAt( _( "ps from the bit centre" ), ml + pw / 2, H - FromDIP( 6 ), 1, text );
        textAt( wxS( "V" ), FromDIP( 12 ), mt - FromDIP( 8 ), 0, text );

        // the persistence: one colour mixed into the background by how many bits pass each cell (log scale, eight
        // steps), drawn as an image of the grid and scaled smoothly, as a scope's display blends its dots
        if( m_nx > 0 && m_ny > 0 && (size_t) m_nx * m_ny <= m_counts.size() )
        {
            const int steps = 8;
            double    max = 1;

            for( double c : m_counts )
                max = std::max( max, c );

            wxImage img( m_nx, m_ny );
            img.InitAlpha();

            for( int iy = 0; iy < m_ny; iy++ )
            {
                for( int j = 0; j < m_nx; j++ )
                {
                    double c = m_counts[(size_t) iy * m_nx + j];
                    int    s = c ? std::min( steps, 1 + (int) std::floor( std::log( 1 + c ) / std::log( 1 + max ) * steps ) ) : 0;
                    double a = s ? 0.18 + 0.82 * s / steps : 0;
                    int    y = m_ny - 1 - iy;
                    img.SetRGB( j, y, (unsigned char) std::lround( bg.Red() + ( trace.Red() - bg.Red() ) * a ),
                                (unsigned char) std::lround( bg.Green() + ( trace.Green() - bg.Green() ) * a ),
                                (unsigned char) std::lround( bg.Blue() + ( trace.Blue() - bg.Blue() ) * a ) );
                    img.SetAlpha( j, y, s ? 255 : 0 );
                }
            }

            int iw = std::max( 1, (int) std::lround( pw ) ), ih = std::max( 1, (int) std::lround( ph ) );
            gc->DrawBitmap( wxBitmap( img.Scale( iw, ih, wxIMAGE_QUALITY_BILINEAR ) ), ml, mt, pw, ph );
        }

        // the reference level, the eye's height and width at the target BER, the mask, the frame
        double cx = m_centre, lo = e.levelMv[0] / 1000 + off, hi = e.levelMv[1] / 1000 + off, mid = ( lo + hi ) / 2;
        gc->SetPen( wxPen( muted, 1, wxPENSTYLE_SHORT_DASH ) );
        line( ml, Y( mid ), ml + pw, Y( mid ) );
        textAt( e.differential ? wxString( wxS( "0 V" ) ) : wxString::Format( wxS( "Vref %.2f V" ), mid ),
                ml + pw - FromDIP( 4 ), Y( mid ) - FromDIP( 4 ), 2, muted );

        if( e.heightMv > 0 && e.widthUi > 0 )
        {
            double xa = X( cx ), c = FromDIP( 5 ), hb = e.heightAtBerMv / 2000, wb = e.widthAtBerUi / 2;
            gc->SetPen( wxPen( text, 1 ) );
            line( xa, Y( mid + hb ), xa, Y( mid - hb ) );
            line( xa - c, Y( mid + hb ), xa + c, Y( mid + hb ) );
            line( xa - c, Y( mid - hb ), xa + c, Y( mid - hb ) );

            if( wb > 0 )
            {
                line( X( cx - wb ), Y( mid ), X( cx + wb ), Y( mid ) );
                line( X( cx - wb ), Y( mid ) - c, X( cx - wb ), Y( mid ) + c );
                line( X( cx + wb ), Y( mid ) - c, X( cx + wb ), Y( mid ) + c );
            }
        }

        wxGraphicsPath d = gc->CreatePath();
        d.MoveToPoint( X( cx - m_hw ), Y( mid ) );
        d.AddLineToPoint( X( cx ), Y( mid + m_hh ) );
        d.AddLineToPoint( X( cx + m_hw ), Y( mid ) );
        d.AddLineToPoint( X( cx ), Y( mid - m_hh ) );
        d.CloseSubpath();
        gc->SetPen( wxPen( red, 1.2 ) );
        gc->SetBrush( wxBrush( wxColour( red.Red(), red.Green(), red.Blue(), 31 ) ) );
        gc->DrawPath( d );

        gc->SetPen( wxPen( frame, 1 ) );
        gc->SetBrush( *wxTRANSPARENT_BRUSH );
        gc->DrawRectangle( ml, mt, pw, ph );

        // the two lines over the plot: what is shown, then the figures and the verdict
        auto sg = []( double v ) { return ( v >= 0 ? "+" : "" ) + Js( v ); };
        textAt( wxString::FromUTF8( m_title ), ml, mt - FromDIP( 26 ), 0, text );
        textAt( wxString::FromUTF8( e.subtitle ), ml + pw, mt - FromDIP( 26 ), 2, muted );
        textAt( wxString::Format( _( "Eye %s mV x %s UI (%s ps) at the target BER" ), wxString::FromUTF8( Js( e.heightAtBerMv ) ),
                                  wxString::FromUTF8( Js( e.widthAtBerUi ) ),
                                  wxString::FromUTF8( Js( JsRound( e.widthAtBerUi * e.uiPs ) ) ) ),
                ml, mt - FromDIP( 9 ), 0, trace );
        textAt( wxString::Format( _( "Mask %s mV x %s UI: %s, margin %s mV, %s UI" ), wxString::FromUTF8( Js( m_hh * 2000 ) ),
                                  wxString::FromUTF8( Js( m_hw * 2 ) ), m_pass ? _( "passes" ) : _( "fails" ),
                                  wxString::FromUTF8( sg( e.marginMv ) ), wxString::FromUTF8( sg( e.marginUi ) ) ),
                ml + pw, mt - FromDIP( 9 ), 2, m_pass ? green : red );
    }

    KIND                m_kind = NONE;
    wxString            m_message;
    std::vector<double> m_t;
    std::vector<SERIES> m_series;
    double              m_vih = 0, m_vil = 0, m_vdd = 1;
    std::string         m_title, m_yUnit, m_vihName, m_vilName;
    int                 m_nx = 0, m_ny = 0;
    double              m_v0 = 0, m_v1 = 1, m_centre = 1, m_hw = 0, m_hh = 0;
    bool                m_pass = false;
    EYE_INFO            m_eyeInfo;
    std::vector<double> m_counts;
};



// ---------------------------------------------------------------- the shared frame of both dialogs

DIALOG_BOARD_ANALYSIS::DIALOG_BOARD_ANALYSIS( PCB_EDIT_FRAME* aFrame, const wxString& aTitle, bool aWithMap,
                                              const wxString& aFirstPage ) :
        DIALOG_SHIM( aFrame, wxID_ANY, aTitle, wxDefaultPosition, wxSize( 1060, 780 ),
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER | wxMAXIMIZE_BOX ),
        m_frame( aFrame ),
        m_poll( this )
{
    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );
    wxWindow*   host = this;

    if( !aFirstPage.IsEmpty() )
    {
        m_book = new wxNotebook( this, wxID_ANY );
        outer->Add( m_book, 1, wxEXPAND | wxALL, 4 );
    }

    PAGE first = m_book ? addPage( aFirstPage ) : PAGE();

    if( m_book )
    {
        m_left = first.left;
        m_right = first.right;
        m_leftSizer = first.leftSizer;
        m_rightSizer = first.rightSizer;
        m_summary = first.summary;
        (void) host;
    }
    else
    {
        wxBoxSizer* columns = new wxBoxSizer( wxHORIZONTAL );

        m_left = new wxPanel( host );
        m_leftSizer = new wxBoxSizer( wxVERTICAL );
        m_left->SetSizer( m_leftSizer );
        m_left->SetMinSize( wxSize( FromDIP( 330 ), -1 ) );

        m_right = new wxPanel( host );
        m_rightSizer = new wxBoxSizer( wxVERTICAL );
        m_right->SetSizer( m_rightSizer );

        wxStaticBoxSizer* result = box( m_right, m_rightSizer, _( "Result" ) );
        m_summary = new HTML_WINDOW( result->GetStaticBox(), wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 150 ) ) );
        result->Add( m_summary, 1, wxEXPAND | wxALL, 2 );
        m_rightSizer->GetItem( result )->SetProportion( 2 );

        columns->Add( m_left, 0, wxEXPAND | wxALL, 5 );
        columns->Add( m_right, 1, wxEXPAND | wxALL, 5 );
        outer->Add( columns, 1, wxEXPAND );
    }

    m_picture = nullptr;

    if( aWithMap )
    {
        wxStaticBoxSizer* map = box( m_right, m_rightSizer, _( "Map" ) );
        m_picture = new ANALYSIS_MAP_PANEL( map->GetStaticBox() );
        map->Add( m_picture, 1, wxEXPAND | wxALL, 2 );
        m_rightSizer->GetItem( map )->SetProportion( 3 );
    }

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


DIALOG_BOARD_ANALYSIS::PAGE DIALOG_BOARD_ANALYSIS::addPage( const wxString& aTitle )
{
    PAGE        p;
    wxPanel*    holder = new wxPanel( m_book );
    wxBoxSizer* columns = new wxBoxSizer( wxHORIZONTAL );

    p.left = new wxPanel( holder );
    p.leftSizer = new wxBoxSizer( wxVERTICAL );
    p.left->SetSizer( p.leftSizer );
    p.left->SetMinSize( wxSize( FromDIP( 330 ), -1 ) );

    p.right = new wxPanel( holder );
    p.rightSizer = new wxBoxSizer( wxVERTICAL );
    p.right->SetSizer( p.rightSizer );

    wxStaticBoxSizer* result = box( p.right, p.rightSizer, _( "Result" ) );
    p.summary = new HTML_WINDOW( result->GetStaticBox(), wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 150 ) ) );
    result->Add( p.summary, 1, wxEXPAND | wxALL, 2 );
    p.rightSizer->GetItem( result )->SetProportion( 2 );

    columns->Add( p.left, 0, wxEXPAND | wxALL, 5 );
    columns->Add( p.right, 1, wxEXPAND | wxALL, 5 );
    holder->SetSizer( columns );
    m_book->AddPage( holder, aTitle );
    m_pages.push_back( p );

    if( m_pages.size() == 1 )
    {
        // no page changes while a run is out: its result belongs to the page it was started from
        m_book->Bind( wxEVT_NOTEBOOK_PAGE_CHANGING,
                      [this]( wxBookCtrlEvent& e )
                      {
                          if( m_running )
                              e.Veto();
                      } );
        m_book->Bind( wxEVT_NOTEBOOK_PAGE_CHANGED,
                      [this]( wxBookCtrlEvent& e )
                      {
                          int i = e.GetSelection();

                          if( i >= 0 && i < (int) m_pages.size() )
                              m_summary = m_pages[i].summary;

                          pageChanged();
                          restyle();
                      } );
    }

    return p;
}


int DIALOG_BOARD_ANALYSIS::page() const
{
    return m_book ? std::max( 0, m_book->GetSelection() ) : 0;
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
    // the page shown: the dialog may open on the page it was closed on, with no page-change event
    if( m_book && page() < (int) m_pages.size() )
        m_summary = m_pages[page()].summary;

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


void DIALOG_BOARD_ANALYSIS::setPins( std::vector<ANALYSIS_OVERLAY::PIN> aPins, std::vector<ANALYSIS_OVERLAY::SEG> aSegs )
{
    KIGFX::VIEW* view = m_frame->GetCanvas()->GetView();

    m_overlay.Clear();

    if( m_showOnBoard->GetValue() && ( !aPins.empty() || !aSegs.empty() ) )
    {
        m_overlay.SetPins( std::move( aPins ), std::move( aSegs ) );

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
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Power Integrity" ), true, _( "DC Drop" ) )
{
    wxStaticBoxSizer* supply = box( m_left, m_leftSizer, _( "Supply" ) );
    m_net = choiceRow( m_left, supply, _( "Net:" ) );
    m_source = textRow( m_left, supply, _( "Source:" ), s_pi.source, _( "found: the regulator output, e.g. U2.5" ) );

    wxStaticBoxSizer* load = box( m_left, m_leftSizer, _( "Load" ) );
    m_current = textRow( m_left, load, _( "Total current (A):" ), wxString::FromUTF8( Num( s_pi.current ) ) );
    m_loads = textRow( m_left, load, _( "Per part or pin:" ), s_pi.loads, _( "optional: U1=0.25, U3.7=50mA" ) );
    m_dcFrom = new wxStaticText( load->GetStaticBox(), wxID_ANY, _( "Working out the rails' loads..." ) );
    m_dcFrom->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    load->Add( m_dcFrom, 0, wxEXPAND | wxALL, 4 );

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

    // the AC page: the same nets
    buildAc( addPage( _( "AC Impedance" ) ) );
    m_acNet->Set( m_net->GetStrings() );
    pick = s_ac.net.IsEmpty() ? wxNOT_FOUND : m_acNet->FindString( s_ac.net );
    m_acNet->SetSelection( pick != wxNOT_FOUND ? pick : ( m_acNet->GetCount() ? 0 : wxNOT_FOUND ) );
    m_pages[1].summary->SetPage( wxS( "<html><body>" ) + _( "Choose the supply net and run." ) + wxS( "</body></html>" ) );

    setSummary( supplies.empty() ? _( "No supply net with copper was found by name (3V3, +5V, VBUS …): choose the net." )
                                 : _( "Choose the supply net and run." ) );

    // the rails' sources, loads and currents from the design, then again once the parts' datasheets are read
    m_inputs = BoardDesignInputs( aFrame->GetBoard(), nlohmann::json::object() );
    nlohmann::json           sheets = m_inputs.value( "datasheets", nlohmann::json::array() );
    std::vector<std::string> missing;
    nlohmann::json           known = DATASHEET_FACTS_JOB::Known( sheets, &missing );
    m_sheetsTotal = sheets.size();

    if( !known.empty() )
        m_inputs = BoardDesignInputs( aFrame->GetBoard(), known );

    // the busiest rail first when no net was chosen before
    for( const nlohmann::json& r : m_inputs.value( "rails", nlohmann::json::array() ) )
    {
        int at = m_net->FindString( wxString::FromUTF8( r.value( "net", std::string() ) ) );

        if( r.value( "current_a", 0.0 ) <= 0 || at == wxNOT_FOUND )
            continue;

        if( s_pi.net.IsEmpty() )
            m_net->SetSelection( at );

        if( s_ac.net.IsEmpty() )
            m_acNet->SetSelection( at );

        break;
    }

    m_net->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& e ) { e.Skip(); fillDc(); } );
    m_acNet->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& e ) { e.Skip(); fillAc(); } );
    fillDc();
    fillAc();

    if( !missing.empty() )
    {
        m_job = DATASHEET_FACTS_JOB::Start( this, sheets,
                                            [this]( const nlohmann::json& aFacts, const std::vector<std::string>& aRead,
                                                    const std::vector<std::string>& aFailed )
                                            {
                                                m_sheetsRead = aRead;
                                                m_sheetsFailed = aFailed;
                                                m_inputs = BoardDesignInputs( m_frame->GetBoard(), aFacts );
                                                fillDc();
                                                fillAc();
                                            } );
    }
    finishDialogSettings();
    SetSize( FromDIP( wxSize( 1060, 820 ) ) );
}


void DIALOG_POWER_INTEGRITY::buildAc( const PAGE& p )
{
    wxStaticBoxSizer* supply = box( p.left, p.leftSizer, _( "Supply" ) );
    m_acNet = choiceRow( p.left, supply, _( "Net:" ) );
    m_acLoad = textRow( p.left, supply, _( "Load:" ), s_ac.load, _( "found: the chips on the net, e.g. U1" ) );

    wxStaticBoxSizer* target = box( p.left, p.leftSizer, _( "Target" ) );
    m_acTarget = textRow( p.left, target, _( "Target (Ω, 0 auto):" ), wxString::FromUTF8( Js( s_ac.target ) ) );
    m_acRipple = textRow( p.left, target, _( "Ripple allowed (%):" ), wxString::FromUTF8( Js( s_ac.ripple ) ) );
    m_acStep = textRow( p.left, target, _( "Current step (A):" ), wxString::FromUTF8( Js( s_ac.step ) ) );
    m_acFmax = textRow( p.left, target, _( "Up to (MHz):" ), wxString::FromUTF8( Js( s_ac.fmax ) ) );

    wxStaticBoxSizer* vrm = box( p.left, p.leftSizer, _( "Regulator" ) );
    m_acVrmR = textRow( p.left, vrm, _( "Output R (mΩ):" ), wxString::FromUTF8( Js( s_ac.vrmR ) ) );
    m_acVrmL = textRow( p.left, vrm, _( "Output L (nH):" ), wxString::FromUTF8( Js( s_ac.vrmL ) ) );

    m_acSuggest = new wxCheckBox( p.left, wxID_ANY, _( "Suggest capacitors to meet the target" ) );
    m_acSuggest->SetValue( s_ac.suggest );
    p.leftSizer->Add( m_acSuggest, 0, wxALL, 6 );

    note( p.left, p.leftSizer,
          _( "The power delivery network as the load sees it, from 10 kHz to 1 GHz: the regulator, every capacitor from "
             "the net to ground with its ESR and ESL (an ESR or ESL field wins over the package's usual value), its "
             "mounting (the run to its via and the via down to the plane) and the plane's spreading inductance to the "
             "load, and the capacitance of the plane pair. The target is the voltage times the ripple over the current "
             "step. The suggestions add standard MLCCs, mounted as the board's own are, until the curve is under the "
             "target." ) );

    wxStaticBoxSizer* plot = box( p.right, p.rightSizer, _( "Impedance" ) );
    m_acPlot = new SI_PLOT_PANEL( plot->GetStaticBox(), FromDIP( 240 ) );
    m_acPlot->Clear( _( "Choose the supply net and run." ) );
    plot->Add( m_acPlot, 1, wxEXPAND | wxALL, 2 );
    p.rightSizer->GetItem( plot )->SetProportion( 4 );

    m_capList = list( p.right, p.rightSizer, _( "Capacitors" ),
                      { _( "Capacitor" ), _( "Value" ), _( "ESR" ), _( "ESL + mount + spread" ), _( "Resonance" ),
                        _( "From load" ) },
                      130 );
    m_capList->SetColumnWidth( 1, FromDIP( 130 ) );
    m_capList->SetColumnWidth( 3, FromDIP( 150 ) );
    m_capList->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 100 ) ) );

    wxStaticBoxSizer* sug = box( p.right, p.rightSizer, _( "Suggestions" ) );
    m_acSuggestions = new HTML_WINDOW( sug->GetStaticBox(), wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 80 ) ) );
    sug->Add( m_acSuggestions, 1, wxEXPAND | wxALL, 2 );
    p.rightSizer->GetItem( sug )->SetProportion( 1 );
    p.rightSizer->GetItem( (size_t) 2 )->SetProportion( 2 );
    p.summary->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 90 ) ) );
    p.rightSizer->GetItem( (size_t) 0 )->SetProportion( 0 );

    m_capList->Bind( wxEVT_LIST_ITEM_SELECTED,
                     [this]( wxListEvent& e )
                     {
                         if( e.GetIndex() >= 0 && e.GetIndex() < (long) m_capsShown.size() )
                             focusOn( m_capsShown[e.GetIndex()].at.x, m_capsShown[e.GetIndex()].at.y );
                     } );
}


DIALOG_POWER_INTEGRITY::~DIALOG_POWER_INTEGRITY()
{
    if( m_job )
        m_job->Cancel();
}


const nlohmann::json* DIALOG_POWER_INTEGRITY::railOf( const wxString& aNet ) const
{
    std::string net = aNet.ToStdString( wxConvUTF8 );

    for( const nlohmann::json& r : m_inputs.value( "rails", nlohmann::json::array() ) )
        if( r.value( "net", std::string() ) == net && r.value( "current_a", 0.0 ) > 0 )
            return &r;

    return nullptr;
}


void DIALOG_POWER_INTEGRITY::put( wxTextCtrl* aField, const wxString& aValue, const std::string& aNet )
{
    auto it = m_filled.find( aField );

    // typed over for this net: left alone
    if( it != m_filled.end() && it->second.second == aNet && aField->GetValue() != it->second.first )
        return;

    aField->ChangeValue( aValue );
    m_filled[aField] = { aValue, aNet };
}


static wxString ampsText( double a )
{
    return a < 0.1 ? wxString::FromUTF8( Num( a * 1000, 1 ) + "mA" ) : wxString::FromUTF8( Num( a, 3 ) );
}


void DIALOG_POWER_INTEGRITY::fillDc()
{
    const nlohmann::json* r = railOf( m_net->GetStringSelection() );
    bool                  reading = m_job && m_sheetsRead.empty() && m_sheetsFailed.empty();
    wxString              sheets = DatasheetsLine( m_sheetsTotal, m_sheetsRead, m_sheetsFailed, reading );

    if( !r )
    {
        m_dcFrom->SetLabel( _( "Nothing on this net is known to draw current: give the load current." ) );
        return;
    }

    std::string net = r->value( "net", std::string() );
    wxString    src, loads;

    for( const nlohmann::json& s : r->value( "source", nlohmann::json::array() ) )
        src << ( src.IsEmpty() ? wxString() : wxString( wxS( ", " ) ) ) << wxString::FromUTF8( s.get<std::string>() );

    for( auto it = ( *r )["loads"].begin(); it != ( *r )["loads"].end(); ++it )
        loads << ( loads.IsEmpty() ? wxString() : wxString( wxS( ", " ) ) ) << wxString::FromUTF8( it.key() ) << wxS( "=" )
              << ampsText( it->get<double>() );

    if( !src.IsEmpty() )
        put( m_source, src, net );

    put( m_current, wxString::FromUTF8( Num( r->value( "current_a", 0.0 ), 3 ) ), net );
    put( m_loads, loads, net );
    std::string srcRef = r->value( "source_ref", std::string() );
    wxString    fromText = srcRef.empty() ? _( "(no regulator or connector found feeding it: give the source)" )
                                          : wxString::Format( _( "from %s" ), wxString::FromUTF8( srcRef ) );
    m_dcFrom->SetLabel( wxString::Format( _( "%s: %s V (%s) %s, %s A worked out from its loads. %s" ), wxString::FromUTF8( net ),
                                          wxString::FromUTF8( Num( r->value( "volts", 0.0 ) ) ),
                                          wxString::FromUTF8( r->value( "volts_from", std::string() ) ), fromText,
                                          wxString::FromUTF8( Num( r->value( "current_a", 0.0 ), 3 ) ), sheets ) );
    m_dcFrom->Wrap( FromDIP( 290 ) );
    m_left->Layout();
}


void DIALOG_POWER_INTEGRITY::fillAc()
{
    const nlohmann::json* r = railOf( m_acNet->GetStringSelection() );

    if( !r )
        return;

    std::string net = r->value( "net", std::string() );
    double      amps = r->value( "current_a", 0.0 );
    std::string best;
    double      most = 0;

    for( auto it = ( *r )["loads"].begin(); it != ( *r )["loads"].end(); ++it )
    {
        bool series = false;

        for( const nlohmann::json& p : m_inputs.value( "parts", nlohmann::json::array() ) )
            if( p.value( "ref", std::string() ) == it.key()
                && ( p.value( "from", std::string() ) == "series" || p.value( "from", std::string() ) == "regulator" ) )
                series = true;

        if( !series && it->get<double>() > most )
        {
            most = it->get<double>();
            best = it.key();
        }
    }

    put( m_acStep, wxString::FromUTF8( Num( std::max( 0.05, std::round( amps * 500 ) / 1000 ), 3 ) ), net );

    if( !best.empty() )
        put( m_acLoad, wxString::FromUTF8( best ), net );
}


void DIALOG_POWER_INTEGRITY::showAc()
{
    if( !m_acRes )
        return;

    const PDN_RESULT& r = *m_acRes;
    auto              hz = []( double f ) { return wxString::FromUTF8( PdnHz( f ) ); };
    wxString          html;

    html << wxS( "<b><font color='" ) << ( r.ok ? wxS( "#2a8a3a" ) : wxS( "#cc3333" ) ) << wxS( "'>" )
         << ( r.ok ? wxString::Format( _( "Under the target (%s Ω) up to %s" ), wxString::FromUTF8( Js( r.targetOhm ) ), hz( r.fMax ) )
                   : wxString::Format( _( "Over the target (%s Ω)" ), wxString::FromUTF8( Js( r.targetOhm ) ) ) )
         << wxS( "</font></b>" );

    for( const PDN_OVER& o : r.over )
        html << wxS( "<div>" ) << hz( o.fromHz ) << wxS( " to " ) << hz( o.toHz ) << wxS( ": peak " )
             << wxString::FromUTF8( Js( o.peakOhm ) ) << wxS( " Ω at " ) << hz( o.atHz ) << wxS( "</div>" );

    std::string loads;

    for( size_t i = 0; i < r.load.size(); i++ )
        loads += ( i ? ", " : "" ) + r.load[i];

    std::string line = "Load " + loads + "; " + std::to_string( r.caps.size() ) + " capacitor" + ( r.caps.size() == 1 ? "" : "s" );

    if( r.plane )
        line += "; plane pair " + r.plane->layer + " / " + r.plane->ground + ", " + Js( r.plane->hMm ) + " mm apart, "
                + Js( r.plane->cNf ) + " nF";
    else
        line += "; no plane pair";

    html << wxS( "<div>" ) << esc( line ) << wxS( "</div>" );

    for( const std::string& n : r.notes )
        html << wxS( "<div><font color='#888888'>" ) << esc( n ) << wxS( "</font></div>" );

    setSummary( html );

    m_acPlot->SetImpedance( r.freqs, r.z, r.zAfter ? *r.zAfter : std::vector<double>(), r.targetOhm, r.fMax,
                            "|Z| of " + r.net + " at " + loads );

    // the capacitors, largest first
    m_capsShown = r.caps;
    std::stable_sort( m_capsShown.begin(), m_capsShown.end(),
                      []( const PDN_CAP& a, const PDN_CAP& b ) { return b.valueF - a.valueF < 0; } );
    m_capList->DeleteAllItems();

    auto fmt = []( double v, int d = 3 ) { return Js( JsRound( v * std::pow( 10.0, d ) ) / std::pow( 10.0, d ) ); };
    auto farad = [&]( double c )
    {
        return c >= 1e-6 ? fmt( c * 1e6, 3 ) + " µF" : c >= 1e-9 ? fmt( c * 1e9, 3 ) + " nF" : fmt( c * 1e12, 1 ) + " pF";
    };

    for( const PDN_CAP& c : m_capsShown )
    {
        long i = m_capList->InsertItem( m_capList->GetItemCount(), wxString::FromUTF8( c.ref ) );
        m_capList->SetItem( i, 1, wxString::FromUTF8( farad( c.valueF ) + " " + c.package ) );
        m_capList->SetItem( i, 2, wxString::FromUTF8( fmt( c.esr * 1000, 1 ) + " mΩ" ) );
        m_capList->SetItem( i, 3, wxString::FromUTF8( fmt( c.eslNh + c.mountNh + c.spreadNh ) + " nH" ) );
        m_capList->SetItem( i, 4, hz( c.srfHz ) );
        m_capList->SetItem( i, 5, wxString::FromUTF8( fmt( c.distanceMm, 1 ) + " mm" ) );
    }

    wxString sg;

    if( !r.suggestions.empty() )
    {
        sg << wxS( "<b>" ) << ( r.okAfter.value_or( false ) ? _( "Adding these meets the target:" ) : _( "Adding these is the closest it gets:" ) )
           << wxS( "</b>" );

        for( const PDN_SUGGESTION& x : r.suggestions )
            sg << wxS( "<div>" ) << x.count << wxS( " x " ) << esc( x.value + " " + x.package + ": " + x.why ) << wxS( "</div>" );
    }
    else
    {
        sg << ( r.ok ? _( "Nothing to add." ) : _( "No standard capacitor helps further: look at the plane pair and the mounting." ) );
    }

    m_acSuggestions->SetPage( wxS( "<html><body>" ) + sg + wxS( "</body></html>" ) );
    restyle();
}


std::function<void()> DIALOG_POWER_INTEGRITY::prepareRun( wxString& aError )
{
    m_runPage = page();

    if( m_runPage == 1 )
    {
        if( m_acNet->GetSelection() == wxNOT_FOUND )
        {
            aError = _( "Choose the supply net." );
            return {};
        }

        s_ac.net = m_acNet->GetStringSelection();
        s_ac.load = m_acLoad->GetValue();
        s_ac.target = numOf( m_acTarget, 0 );
        s_ac.ripple = numOf( m_acRipple, 5 );
        s_ac.step = numOf( m_acStep, 1 );
        s_ac.fmax = numOf( m_acFmax, 100 );
        s_ac.vrmR = numOf( m_acVrmR, 5 );
        s_ac.vrmL = numOf( m_acVrmL, 30 );
        s_ac.suggest = m_acSuggest->GetValue();

        // as the web page passes them (pcbdialogs/integrity.ts runAc)
        m_acOptions = PDN_OPTIONS();
        m_acOptions.net = s_ac.net.ToStdString( wxConvUTF8 );

        if( const nlohmann::json* r = railOf( s_ac.net ) )
            if( r->value( "volts_from", std::string() ) != "its name" && r->value( "volts", 0.0 ) > 0 )
                m_acOptions.volts = r->value( "volts", 0.0 );

        if( s_ac.target > 0 )
            m_acOptions.targetOhm = s_ac.target;

        if( s_ac.ripple > 0 )
            m_acOptions.ripplePct = s_ac.ripple;

        if( s_ac.step > 0 )
            m_acOptions.transientA = s_ac.step;

        m_acOptions.load = s_ac.load.Strip( wxString::both ).ToStdString( wxConvUTF8 );

        if( s_ac.fmax > 0 )
            m_acOptions.fMax = s_ac.fmax * 1e6;

        if( s_ac.vrmR > 0 )
            m_acOptions.vrmR = s_ac.vrmR / 1000;

        if( s_ac.vrmL > 0 )
            m_acOptions.vrmLnH = s_ac.vrmL;

        m_acOptions.suggest = s_ac.suggest;
        m_phys = ReadBoard( m_frame->GetBoard() );
        m_acRes.reset();

        return [this]()
        {
            m_acRes = std::make_unique<PDN_RESULT>( PdnAc( *m_phys, m_acOptions ) );
        };
    }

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

    // the rail's voltage from its regulator's feedback divider when the name does not say it
    if( const nlohmann::json* r = railOf( s_pi.net ) )
        if( r->value( "volts_from", std::string() ) != "its name" && r->value( "volts", 0.0 ) > 0 )
            m_options.volts = r->value( "volts", 0.0 );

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
    if( m_runPage == 1 )
    {
        showAc();
        return;
    }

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
    if( page() == 1 )
    {
        // the capacitors on the board, the map off
        setOverlay( nullptr, 0, 1, wxEmptyString, {}, {} );
        std::vector<ANALYSIS_OVERLAY::PIN> pins;

        if( m_acRes )
        {
            for( const PDN_CAP& c : m_acRes->caps )
                pins.push_back( { c.at.x, c.at.y, 0.6, 0.08, KIGFX::COLOR4D( 90 / 255.0, 160 / 255.0, 240 / 255.0, 0.9 ), false } );
        }

        setPins( std::move( pins ) );
        return;
    }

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
    // the parts' power and limits and the rails' currents, worked out from the design and the parts' datasheets
    wxStaticBoxSizer* heatParts = box( m_left, m_leftSizer, _( "Heat sources" ) );
    wxStaticBoxSizer* heat = box( m_left, m_leftSizer, _( "Rail currents" ) );
    m_heat = std::make_unique<HEAT_INPUTS_PANEL>( this, aFrame->GetBoard(), heatParts->GetStaticBox(), heatParts,
                                                  heat->GetStaticBox(), heat,
                                                  [this]( double x, double y ) { focusOn( x, y ); } );
    m_couple = new wxCheckBox( heat->GetStaticBox(), wxID_ANY, _( "Couple with the DC drop" ) );
    m_couple->SetToolTip( _( "Solve the rails' copper loss and temperature together: hot copper has more resistance." ) );
    m_couple->SetValue( s_th.couple );
    heat->Add( m_couple, 0, wxALL, 4 );

    wxStaticBoxSizer* air = box( m_left, m_leftSizer, _( "Air" ) );
    m_ambient = textRow( m_left, air, _( "Ambient (°C):" ), wxString::FromUTF8( Num( s_th.ambient ) ) );
    m_airflow = textRow( m_left, air, _( "Airflow (m/s, 0 still):" ), wxString::FromUTF8( Num( s_th.airflow ) ) );

    wxStaticBoxSizer* limits = box( m_left, m_leftSizer, _( "Limits" ) );
    m_boardMax = textRow( m_left, limits, _( "Board under (°C):" ), wxString::FromUTF8( Num( s_th.boardMax ) ) );

    wxStaticBoxSizer* map = box( m_left, m_leftSizer, _( "Map" ) );
    m_layer = choiceRow( m_left, map, _( "Layer:" ) );
    m_layer->Append( _( "(after a run)" ) );
    m_layer->SetSelection( 0 );
    m_cell = textRow( m_left, map, _( "Cell (mm, 0 auto):" ), wxString::FromUTF8( Num( s_th.cell ) ) );
    m_showOnBoard = new wxCheckBox( map->GetStaticBox(), wxID_ANY, _( "Show the map on the board" ) );
    m_showOnBoard->SetValue( s_th.show );
    map->Add( m_showOnBoard, 0, wxALL, 4 );

    note( m_left, m_leftSizer,
          _( "The parts' power is worked out from the design: a Power field when a part has one, else its datasheet's "
             "supply current at the rail it sits on, a regulator's loss from its input, output and efficiency, LED and "
             "termination currents from their resistors, and a typical figure for what the part is when nothing better is "
             "known. Select a part to see how its number was found. The board is then solved for its steady temperature "
             "over every copper layer of its stackup; each rail's copper heats as I²R from the DC drop solve. A part is "
             "held to its datasheet's Tj max or Max Temp field (else 85 °C for a chip, 125 °C for a passive). Fill the "
             "zones first." ) );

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

    setSummary( _( "The parts' power and the rails' current are worked out from the design and its datasheets; type over any of them, then run." ) );
    finishDialogSettings();
    SetSize( FromDIP( wxSize( 1060, 800 ) ) );
}


DIALOG_THERMAL_MAP::~DIALOG_THERMAL_MAP() = default;


std::function<void()> DIALOG_THERMAL_MAP::prepareRun( wxString& aError )
{
    s_th.couple = m_couple->GetValue();
    s_th.ambient = numOf( m_ambient, 25 );
    s_th.airflow = numOf( m_airflow, 0 );
    s_th.boardMax = numOf( m_boardMax, 105 );
    s_th.cell = numOf( m_cell, 0 );

    m_options = THERMAL_OPTIONS();
    auto pairsOf = []( const nlohmann::json& aMap )
    {
        std::vector<std::pair<std::string, double>> out;

        for( auto it = aMap.begin(); it != aMap.end(); ++it )
            if( it->is_number() )
                out.emplace_back( it.key(), it->get<double>() );

        return out;
    };

    m_options.powers = pairsOf( m_heat->Powers() );
    m_options.limits = pairsOf( m_heat->Limits() );
    m_options.thetaJb = pairsOf( m_heat->ThetaJb() );
    m_options.couple = s_th.couple;
    m_options.ambientC = s_th.ambient;
    m_options.airflowMs = s_th.airflow > 0 ? s_th.airflow : 0;
    m_options.boardMaxC = s_th.boardMax > 0 ? s_th.boardMax : 105;
    m_options.cell = s_th.cell > 0 ? s_th.cell : -1;

    nlohmann::json rails = m_heat->Rails();

    for( auto it = rails.begin(); it != rails.end(); ++it )
    {
        THERMAL_RAIL rail;
        rail.net = it.key();
        rail.current = it->value( "current", -1.0 );
        rail.volts = it->value( "volts", -1.0 );
        rail.loads = pairsOf( it->value( "loads", nlohmann::json::object() ) );

        for( const nlohmann::json& s : it->value( "source", nlohmann::json::array() ) )
            if( s.is_string() )
                rail.source.push_back( s.get<std::string>() );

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
        m_partList->SetItem( i, 2, p.powerFrom == "given" && !m_heat->From( p.ref ).IsEmpty() ? m_heat->From( p.ref )
                                   : from.count( p.powerFrom ) ? from.at( p.powerFrom ) : wxString() );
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


// ---------------------------------------------------------------- Signal Integrity: Waveform, Eye / Channel, DDR Timing

namespace
{
struct WAVE_SAVED
{
    std::string net;
    wxString    driver, models;
    double      freq = 0;
    int         corner = 0;
    bool        crosstalk = true;
} s_wave;

struct CHANNEL_SAVED
{
    std::string net, tx, rx, ts;
    double      rate = 0, dfe = 0, rj = 0;
    wxString    ffe, ctle = wxS( "auto" ), models;
} s_channel;

struct DDR_SAVED
{
    int      family = 0;
    double   rate = 0;
    wxString controller, memories, models;
    bool     simulate = true;
} s_ddr;

const char* CORNERS[] = { "typ", "min", "max" };
const char* FAMILIES[] = { "", "ddr2", "ddr3", "ddr4", "lpddr4" };


/// "U1 = part.ibs [component] [model]; * = vdd 1.8 ron 30": the pin models typed into a page, as the web page reads
/// them (pcbdialogs/si-analysis.ts parseModels).
nlohmann::json parseModels( const wxString& aText )
{
    static const std::regex lineRe( R"(^\s*([^=\s]+)\s*=\s*(.+)$)" );
    static const std::regex keyRe( R"(^(vdd|ron|rise|c|vih|vil|odt)$)", std::regex::icase );
    static const std::regex ibsRe( R"(\.ibs$)", std::regex::icase );
    nlohmann::json          out = nlohmann::json::object();
    std::string             text = aText.ToStdString( wxConvUTF8 );
    std::vector<std::string> lines;
    std::string             cur;

    for( char c : text )
    {
        if( c == ';' || c == '\n' )
        {
            lines.push_back( cur );
            cur.clear();
        }
        else
        {
            cur += c;
        }
    }

    lines.push_back( cur );

    for( const std::string& line : lines )
    {
        std::smatch m;

        if( !std::regex_match( line, m, lineRe ) )
            continue;

        std::vector<std::string> toks;
        std::string              rest = m[2].str(), t;

        for( char c : rest )
        {
            if( std::isspace( (unsigned char) c ) )
            {
                if( !t.empty() )
                    toks.push_back( t );

                t.clear();
            }
            else
            {
                t += c;
            }
        }

        if( !t.empty() )
            toks.push_back( t );

        nlohmann::json spec = nlohmann::json::object();

        for( size_t i = 0; i < toks.size(); i++ )
        {
            const std::string& k = toks[i];

            if( std::regex_search( k, ibsRe ) )
            {
                spec["ibis"] = k;

                if( i + 1 < toks.size() && !std::regex_match( toks[i + 1], keyRe ) )
                    spec["component"] = toks[++i];

                if( i + 1 < toks.size() && !std::regex_match( toks[i + 1], keyRe ) )
                    spec["model"] = toks[++i];
            }
            else if( std::regex_match( k, keyRe ) && i + 1 < toks.size() )
            {
                std::string key = k;

                for( char& c : key )
                    c = (char) std::tolower( (unsigned char) c );

                key = key == "rise" ? "rise_ns" : key == "c" ? "c_pf" : key;
                spec[key] = std::atof( toks[++i].c_str() );
            }
        }

        out[m[1].str()] = spec;
    }

    return out.empty() ? nlohmann::json() : out;
}


/// A number as the web page prints it: rounded to aDecimals, "-" when there is none.
wxString fmtJ( const nlohmann::json& v, int aDecimals = 3 )
{
    if( !v.is_number() )
        return wxS( "-" );

    double p = std::pow( 10.0, aDecimals );
    return wxString::FromUTF8( Js( JsRound( v.get<double>() * p ) / p ) );
}


wxString jsText( const nlohmann::json& v )
{
    if( v.is_string() )
        return wxString::FromUTF8( v.get<std::string>() );

    if( v.is_number() )
        return wxString::FromUTF8( Js( v.get<double>() ) );

    return wxEmptyString;
}


std::vector<double> numbers( const nlohmann::json& v )
{
    std::vector<double> out;

    if( v.is_array() )
    {
        for( const nlohmann::json& x : v )
            out.push_back( x.is_number() ? x.get<double>() : std::nan( "" ) );
    }

    return out;
}
} // namespace


void DIALOG_SIGNAL_INTEGRITY::fillNets()
{
    BOARD*                board = m_frame->GetBoard();
    std::set<int>         routed;
    std::set<std::string> seen;

    for( PCB_TRACK* t : board->Tracks() )
    {
        if( t->Type() != PCB_VIA_T )
            routed.insert( t->GetNetCode() );
    }

    std::vector<std::pair<bool, std::string>> nets;
    static const std::regex skip( R"(^/?(GND|VSS))", std::regex::icase );
    static const std::regex unconnected( R"(^/?unconnected-)", std::regex::icase );

    for( NETINFO_ITEM* n : board->GetNetInfo() )
    {
        std::string name = n->GetNetname().ToStdString( wxConvUTF8 );

        if( name.empty() || std::regex_search( name, unconnected ) || std::regex_search( name, skip ) || !seen.insert( name ).second )
            continue;

        nets.push_back( { routed.count( n->GetNetCode() ) > 0, name } );
    }

    // routed nets first, then by name
    std::stable_sort( nets.begin(), nets.end(),
                      []( const auto& a, const auto& b )
                      {
                          if( a.first != b.first )
                              return a.first;

                          return wxString::FromUTF8( a.second ).CmpNoCase( wxString::FromUTF8( b.second ) ) < 0;
                      } );

    m_netNames.clear();
    wxArrayString items;

    for( const auto& [r, n] : nets )
    {
        m_netNames.push_back( n );
        items.Add( wxString::FromUTF8( n ) );
    }

    for( auto [combo, saved] : { std::make_pair( m_wNet, &s_wave.net ), std::make_pair( m_cNet, &s_channel.net ) } )
    {
        combo->Set( items );
        combo->AutoComplete( items );
        auto it = std::find( m_netNames.begin(), m_netNames.end(), *saved );

        if( it != m_netNames.end() )
            combo->SetValue( wxString::FromUTF8( *saved ) );
        else if( !items.empty() )
            combo->SetSelection( 0 );
    }
}


wxComboBox* DIALOG_SIGNAL_INTEGRITY::netRow( wxSizer* aBox )
{
    wxStaticBoxSizer* sb = static_cast<wxStaticBoxSizer*>( aBox );
    wxWindow*         p = sb->GetStaticBox();
    wxBoxSizer*       row = new wxBoxSizer( wxHORIZONTAL );
    wxStaticText*     label = new wxStaticText( p, wxID_ANY, _( "Net:" ) );
    label->SetMinSize( wxSize( FromDIP( 160 ), -1 ) );
    wxComboBox* ctrl = new wxComboBox( p, wxID_ANY );
    ctrl->SetHint( _( "type or pick a routed net" ) );
    row->Add( label, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    row->Add( ctrl, 1, wxEXPAND );
    sb->Add( row, 0, wxEXPAND | wxALL, 3 );
    return ctrl;
}


std::string DIALOG_SIGNAL_INTEGRITY::netOf( wxComboBox* aBox ) const
{
    std::string typed = aBox->GetValue().Strip( wxString::both ).ToStdString( wxConvUTF8 );

    if( typed.empty() )
        return std::string();

    // the board's spelling first, then the name without its sheet path
    for( const std::string& n : m_netNames )
    {
        if( n == typed )
            return n;
    }

    for( const std::string& n : m_netNames )
    {
        if( wxString::FromUTF8( n ).CmpNoCase( wxString::FromUTF8( typed ) ) == 0
            || ( n.size() > typed.size() && n.compare( n.size() - typed.size() - 1, std::string::npos, "/" + typed ) == 0 ) )
            return n;
    }

    return typed;
}


nlohmann::json DIALOG_SIGNAL_INTEGRITY::modelFiles() const
{
    nlohmann::json          out = nlohmann::json::object();
    wxString                root = m_frame->Prj().GetProjectPath();
    static const std::regex modelRe( R"(\.(ibs|ami|s\d+p)$)", std::regex::icase );
    int                     visited = 0;

    if( root.IsEmpty() || !wxDirExists( root ) )
        return out;

    // the project folder and two levels under it, as the web reads the project's files
    std::function<void( const wxString&, const wxString&, int )> walk =
            [&]( const wxString& aDir, const wxString& aRel, int aDepth )
    {
        wxDir    dir( aDir );
        wxString name;

        if( !dir.IsOpened() )
            return;

        for( bool more = dir.GetFirst( &name, wxEmptyString, wxDIR_FILES ); more && out.size() < 24 && visited < 4000;
             more = dir.GetNext( &name ) )
        {
            visited++;
            std::string n = name.ToStdString( wxConvUTF8 );

            if( !std::regex_search( n, modelRe ) )
                continue;

            wxFileName fn( aDir, name );

            if( fn.GetSize() > 32 * 1024 * 1024 )
                continue;

            wxFFile f( fn.GetFullPath(), wxS( "rb" ) );
            wxString text;

            if( f.IsOpened() && f.ReadAll( &text, wxConvUTF8 ) )
                out[( aRel + name ).ToStdString( wxConvUTF8 )] = text.ToStdString( wxConvUTF8 );
        }

        if( aDepth >= 2 )
            return;

        for( bool more = dir.GetFirst( &name, wxEmptyString, wxDIR_DIRS ); more && visited < 4000; more = dir.GetNext( &name ) )
        {
            visited++;

            if( name.StartsWith( wxS( "." ) ) || name.EndsWith( wxS( "-backups" ) ) || name == wxS( "node_modules" ) )
                continue;

            walk( aDir + wxFileName::GetPathSeparator() + name, aRel + name + wxS( "/" ), aDepth + 1 );
        }
    };

    walk( root, wxEmptyString, 0 );
    return out;
}


void DIALOG_SIGNAL_INTEGRITY::buildWaveform( const PAGE& p )
{
    wxStaticBoxSizer* net = box( p.left, p.leftSizer, _( "Net" ) );
    m_wNet = netRow( net );
    m_wDriver = textRow( p.left, net, _( "Driver pin:" ), s_wave.driver, _( "found: an output pin, e.g. U1.12" ) );

    wxStaticBoxSizer* models = box( p.left, p.leftSizer, _( "Models" ) );
    m_wModels = textRow( p.left, models, _( "Pin models:" ), s_wave.models, _( "U1 = part.ibs; * = vdd 1.8 ron 30 rise 0.8" ) );
    m_wCorner = choiceRow( p.left, models, _( "Corner:" ) );
    m_wCorner->Append( _( "Typical" ) );
    m_wCorner->Append( _( "Slow (min)" ) );
    m_wCorner->Append( _( "Fast (max)" ) );
    m_wCorner->SetSelection( s_wave.corner );

    wxStaticBoxSizer* stim = box( p.left, p.leftSizer, _( "Stimulus" ) );
    m_wFreq = textRow( p.left, stim, _( "Clock (MHz, 0 pulse):" ), wxString::FromUTF8( Js( s_wave.freq ) ) );
    m_wXtalk = new wxCheckBox( stim->GetStaticBox(), wxID_ANY, _( "Crosstalk from the tracks beside it" ) );
    m_wXtalk->SetValue( s_wave.crosstalk );
    stim->Add( m_wXtalk, 0, wxALL, 4 );

    note( p.left, p.leftSizer,
          _( "The routed net is read as transmission lines: each track at the impedance and delay its width gives on the "
             "stackup, each via barrel a short line with its stub, the series parts and terminations as they are. The "
             "driver and receivers come from their IBIS files (a pin model line such as U1 = mcu.ibs names the file, its "
             "component and model; a footprint whose Sim.Library field names an .ibs file is read from it), else the "
             "interface's usual CMOS pin. Crosstalk takes each track beside the net, simulates its own driver, and "
             "couples its edge with the coefficients a 2D field solve of the pair's cross-section gives." ) );

    wxStaticBoxSizer* plot = box( p.right, p.rightSizer, _( "Waveforms" ) );
    m_wPlot = new SI_PLOT_PANEL( plot->GetStaticBox(), FromDIP( 220 ) );
    m_wPlot->Clear( _( "Choose a routed net and run." ) );
    plot->Add( m_wPlot, 1, wxEXPAND | wxALL, 2 );
    p.rightSizer->GetItem( plot )->SetProportion( 4 );

    m_wRx = list( p.right, p.rightSizer, _( "Receivers" ),
                  { _( "Receiver" ), _( "Delay rise / fall (ns)" ), _( "Route" ), _( "Overshoot" ), _( "Undershoot" ),
                    _( "Ringback margin" ), _( "Settles (ns)" ), _( "Crosstalk" ) },
                  80 );
    m_wRx->SetColumnWidth( 1, FromDIP( 140 ) );
    m_wRx->SetColumnWidth( 2, FromDIP( 130 ) );
    m_wRx->SetColumnWidth( 5, FromDIP( 115 ) );

    m_wSect = sectionsList( p, WAVEFORM );

    wxStaticBoxSizer* xt = box( p.right, p.rightSizer, _( "Crosstalk" ) );
    wxBoxSizer*       xrow = new wxBoxSizer( wxHORIZONTAL );
    m_wXList = new wxListCtrl( xt->GetStaticBox(), wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 80 ) ),
                               wxLC_REPORT | wxLC_SINGLE_SEL );
    int col = 0;

    for( const wxString& c : { _( "Aggressor" ), _( "Layer" ), _( "Coupled" ), _( "Gap" ), _( "Kb / Kf" ),
                               _( "Near / far end" ), _( "At receiver" ) } )
    {
        m_wXList->InsertColumn( col, c, wxLIST_FORMAT_LEFT, FromDIP( col == 0 ? 130 : col == 5 ? 105 : 72 ) );
        col++;
    }

    m_wXPlot = new SI_PLOT_PANEL( xt->GetStaticBox(), FromDIP( 80 ) );
    m_wXPlot->Clear( wxEmptyString );
    m_wXList->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 80 ) ) );
    xrow->Add( m_wXList, 3, wxEXPAND | wxRIGHT, 4 );
    xrow->Add( m_wXPlot, 2, wxEXPAND );
    xt->Add( xrow, 1, wxEXPAND | wxALL, 2 );
    p.rightSizer->GetItem( xt )->SetProportion( 2 );

    m_wFind = list( p.right, p.rightSizer, _( "Findings" ), { wxString(), _( "Description" ) }, 70 );
    m_wFind->SetColumnWidth( 0, FromDIP( 64 ) );
    m_wFind->SetColumnWidth( 1, FromDIP( 900 ) );

    for( wxListCtrl* l : { m_wRx, m_wFind } )
        l->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 70 ) ) );

    p.summary->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 90 ) ) );
    p.rightSizer->GetItem( (size_t) 0 )->SetProportion( 0 );

    m_wXList->Bind( wxEVT_LIST_ITEM_SELECTED,
                    [this]( wxListEvent& e )
                    {
                        const nlohmann::json& xs = m_answer[WAVEFORM].value( "crosstalk", nlohmann::json::array() );

                        if( e.GetIndex() >= 0 && e.GetIndex() < (long) xs.size() && xs[e.GetIndex()]["at"].is_array() )
                            focusOn( xs[e.GetIndex()]["at"][0].get<double>(), xs[e.GetIndex()]["at"][1].get<double>() );
                    } );
}


void DIALOG_SIGNAL_INTEGRITY::buildChannel( const PAGE& p )
{
    wxStaticBoxSizer* ch = box( p.left, p.leftSizer, _( "Channel" ) );
    m_cNet = netRow( ch );
    m_cTouchstone = choiceRow( p.left, ch, _( "Or Touchstone:" ) );
    m_cRate = textRow( p.left, ch, _( "Line rate (Gb/s, 0 auto):" ), wxString::FromUTF8( Js( s_channel.rate ) ) );

    wxStaticBoxSizer* eq = box( p.left, p.leftSizer, _( "Equalisation" ) );
    m_cFfe = textRow( p.left, eq, _( "Tx FFE taps:" ), s_channel.ffe, _( "-0.1, 0.8, -0.1 (or auto)" ) );
    m_cCtle = textRow( p.left, eq, _( "Rx CTLE (dB):" ), s_channel.ctle, _( "dB, or auto" ) );
    m_cDfe = textRow( p.left, eq, _( "Rx DFE taps:" ), wxString::FromUTF8( Js( s_channel.dfe ) ) );
    m_cTxAmi = choiceRow( p.left, eq, _( "Tx .ami:" ) );
    m_cRxAmi = choiceRow( p.left, eq, _( "Rx .ami:" ) );

    wxStaticBoxSizer* pins = box( p.left, p.leftSizer, _( "Pins and jitter" ) );
    m_cModels = textRow( p.left, pins, _( "Pin models:" ), s_channel.models, _( "U1 = phy.ibs" ) );
    m_cRj = textRow( p.left, pins, _( "Random jitter (ps):" ), wxString::FromUTF8( Js( s_channel.rj ) ) );

    note( p.left, p.leftSizer,
          _( "The channel's transfer function from the driver to the receiver's die, with conductor and dielectric loss "
             "on every line, the vias, stubs and other loads, or from a Touchstone file in the project (simulate_em "
             "writes one). Its pulse response builds the eye of a pseudo-random pattern, after a transmitter FFE, a "
             "receiver CTLE and a DFE: the statistical flow of IBIS-AMI. An .ami file's executable is not run: its "
             "declared taps, CTLE peaking and DFE taps set the built-in equalisers. The eye is checked against the "
             "interface's receiver mask at a 1e-12 bit error ratio." ) );

    wxStaticBoxSizer* eye = box( p.right, p.rightSizer, _( "Eye" ) );
    m_cEye = new SI_PLOT_PANEL( eye->GetStaticBox(), FromDIP( 400 ) );
    m_cEye->Clear( _( "Choose the net (a pair's positive net) and run." ) );
    eye->Add( m_cEye, 1, wxEXPAND | wxALL, 2 );
    p.rightSizer->GetItem( eye )->SetProportion( 5 );

    m_cSect = sectionsList( p, CHANNEL );
    m_cFind = list( p.right, p.rightSizer, _( "Findings" ), { wxString(), _( "Description" ) }, 80 );
    m_cFind->SetColumnWidth( 0, FromDIP( 64 ) );
    m_cFind->SetColumnWidth( 1, FromDIP( 900 ) );
    m_cFind->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 80 ) ) );
    p.summary->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 100 ) ) );
    p.rightSizer->GetItem( (size_t) 0 )->SetProportion( 0 );
}


void DIALOG_SIGNAL_INTEGRITY::buildDdr( const PAGE& p )
{
    wxStaticBoxSizer* mem = box( p.left, p.leftSizer, _( "Memory" ) );
    m_dFamily = choiceRow( p.left, mem, _( "Family:" ) );

    for( const wxString& f : { _( "Found from the nets" ), wxString( wxS( "DDR2" ) ), wxString( wxS( "DDR3" ) ),
                               wxString( wxS( "DDR4" ) ), wxString( wxS( "LPDDR4" ) ) } )
        m_dFamily->Append( f );

    m_dFamily->SetSelection( s_ddr.family );
    m_dRate = textRow( p.left, mem, _( "Data rate (MT/s):" ), wxString::FromUTF8( Js( s_ddr.rate ) ) );
    m_dController = textRow( p.left, mem, _( "Controller:" ), s_ddr.controller, _( "found: U1" ) );
    m_dMemories = textRow( p.left, mem, _( "Memories:" ), s_ddr.memories, _( "found by part: U2, U3" ) );

    // the family, rate, controller and memories worked out from the part numbers (design_inputs.cpp): the rate is the
    // lower of what the memory's speed grade and the controller's data sheet allow
    {
        nlohmann::json   d = BoardDesignInputs( m_frame->GetBoard(), nlohmann::json::object() );
        wxStaticText*    found = new wxStaticText( mem->GetStaticBox(), wxID_ANY, wxString() );
        found->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
        mem->Add( found, 0, wxEXPAND | wxALL, 4 );

        if( d.contains( "ddr" ) && d["ddr"].is_object() )
        {
            const nlohmann::json& x = d["ddr"];
            static const char*    fams[] = { "", "ddr2", "ddr3", "ddr4", "lpddr4" };
            std::string           fam = x.value( "family", std::string() );

            if( s_ddr.family <= 0 )
                for( int i = 1; i < 5; i++ )
                    if( fam == fams[i] )
                        m_dFamily->SetSelection( i );

            if( !( s_ddr.rate > 0 ) && x.value( "rate_mts", 0.0 ) > 0 )
                m_dRate->ChangeValue( wxString::FromUTF8( Js( x.value( "rate_mts", 0.0 ) ) ) );

            if( s_ddr.controller.Strip( wxString::both ).IsEmpty() )
                m_dController->ChangeValue( wxString::FromUTF8( x.value( "controller", std::string() ) ) );

            if( s_ddr.memories.Strip( wxString::both ).IsEmpty() )
            {
                wxString mems;

                for( const nlohmann::json& m : x.value( "memories", nlohmann::json::array() ) )
                    mems << ( mems.IsEmpty() ? wxString() : wxString( wxS( ", " ) ) ) << wxString::FromUTF8( m.get<std::string>() );

                m_dMemories->ChangeValue( mems );
            }

            wxString famUp = wxString::FromUTF8( fam ).Upper();
            found->SetLabel( wxString::Format( _( "%s at %s MT/s: %s." ), famUp, wxString::FromUTF8( Js( x.value( "rate_mts", 0.0 ) ) ),
                                               wxString::FromUTF8( x.value( "rate_from", std::string() ) ) ) );
        }
        else
        {
            found->SetLabel( _( "No DDR memory part was recognised: the family is found from the net names." ) );
        }

        found->Wrap( FromDIP( 290 ) );
    }

    wxStaticBoxSizer* pins = box( p.left, p.leftSizer, _( "Pins" ) );
    m_dModels = textRow( p.left, pins, _( "Pin models:" ), s_ddr.models, _( "U2 = mt41k.ibs" ) );
    m_dSimulate = new wxCheckBox( pins->GetStaticBox(), wxID_ANY, _( "Simulate each net (else electrical length)" ) );
    m_dSimulate->SetValue( s_ddr.simulate );
    pins->Add( m_dSimulate, 0, wxALL, 4 );

    note( p.left, p.leftSizer,
          _( "The bus is found by its net names (DQ, DQS, DM, address and command, CK). Each net is simulated from the "
             "controller's pin into every memory pin's load; the DQ to DQS skew of every byte lane, the address and "
             "command to clock skew at every memory and the skew inside each pair are checked, with the setup and hold "
             "margins they leave against JEDEC's base tDS / tDH / tIS / tIH (DDR4: the DQ receiver mask). Type your "
             "memory's own values into a script or the MCP tool to override them." ) );

    m_dChecks = list( p.right, p.rightSizer, _( "Timing checks" ),
                      { wxString(), _( "Check" ), _( "Group" ), _( "Memory" ), _( "Value" ), _( "Limit" ), _( "Margin" ),
                        _( "Worst" ) },
                      180 );
    m_dChecks->SetColumnWidth( 0, FromDIP( 50 ) );
    m_dChecks->SetColumnWidth( 1, FromDIP( 250 ) );
    m_dChecks->SetColumnWidth( 7, FromDIP( 150 ) );
    m_dNets = list( p.right, p.rightSizer, _( "Nets" ),
                    { _( "Net" ), _( "Group" ), _( "Flight time (ns) per memory" ), _( "Routed (mm)" ) }, 140 );
    m_dNets->SetColumnWidth( 0, FromDIP( 160 ) );
    m_dNets->SetColumnWidth( 2, FromDIP( 300 ) );
    m_dNets->SetColumnWidth( 3, FromDIP( 160 ) );
    m_dFind = list( p.right, p.rightSizer, _( "Findings" ), { wxString(), _( "Description" ) }, 80 );
    m_dFind->SetColumnWidth( 0, FromDIP( 64 ) );
    m_dFind->SetColumnWidth( 1, FromDIP( 900 ) );

    for( wxListCtrl* l : { m_dChecks, m_dNets, m_dFind } )
        l->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 80 ) ) );

    p.summary->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 100 ) ) );
    p.rightSizer->GetItem( (size_t) 0 )->SetProportion( 0 );
    p.rightSizer->GetItem( (size_t) 1 )->SetProportion( 3 );
    p.rightSizer->GetItem( (size_t) 2 )->SetProportion( 2 );
}


void DIALOG_SIGNAL_INTEGRITY::showFindings( wxListCtrl* aList, const nlohmann::json& r )
{
    aList->DeleteAllItems();

    for( const nlohmann::json& f : r.value( "findings", nlohmann::json::array() ) )
    {
        std::string level = f.value( "level", std::string( "note" ) );
        wxString    lvl = level == "error" ? _( "Error" ) : level == "warning" ? _( "Warning" ) : _( "Note" );
        long        i = aList->InsertItem( aList->GetItemCount(), lvl );
        aList->SetItem( i, 1, wxString::FromUTF8( f.value( "text", std::string() ) ) );
        aList->SetItemTextColour( i, levelColour( level, 1 ).Darkened( 0.15 ).ToColour() );
    }

    for( const nlohmann::json& n : r.value( "notes", nlohmann::json::array() ) )
    {
        long i = aList->InsertItem( aList->GetItemCount(), wxEmptyString );
        aList->SetItem( i, 1, jsText( n ) );
        aList->SetItemTextColour( i, wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    }
}


void DIALOG_SIGNAL_INTEGRITY::showWaveform( const nlohmann::json& r )
{
    wxString html;
    bool     ok = r.value( "ok", false );
    html << wxS( "<b><font color='" ) << ( ok ? wxS( "#2a8a3a" ) : wxS( "#cc3333" ) ) << wxS( "'>" )
         << ( ok ? _( "Clean edges" ) : _( "Needs work" ) ) << wxS( "</font></b>" );

    for( const nlohmann::json& t : r.value( "summary", nlohmann::json::array() ) )
        html << wxS( "<div>" ) << esc( t.get<std::string>() ) << wxS( "</div>" );

    setSummary( html );

    if( r.contains( "waves" ) )
    {
        const nlohmann::json&               w = r["waves"];
        std::vector<SI_PLOT_PANEL::SERIES> series;

        for( const nlohmann::json& s : w["series"] )
            series.push_back( { s.value( "name", std::string() ), numbers( s["v"] ), s.value( "dashed", false ) } );

        m_wPlot->SetWave( numbers( w["t"] ), std::move( series ), w.value( "vih", 0.0 ), w.value( "vil", 0.0 ),
                          w.value( "vdd", 1.0 ), r.value( "net", std::string() ) + ": reflections", "V" );
    }

    if( r.contains( "xtalk_wave" ) )
    {
        std::vector<double> mv = numbers( r["xtalk_wave"]["v"] );
        double              pk = 1;

        for( double& v : mv )
        {
            v *= 1000;
            pk = std::max( pk, std::fabs( v ) );
        }

        m_wXPlot->SetWave( numbers( r["xtalk_wave"]["t"] ), { { "at the receiver (mV)", mv, false } }, pk, -pk, pk,
                           "", "mV", "peak", "peak" );
    }
    else
    {
        m_wXPlot->Clear( r.contains( "crosstalk" ) ? wxString() : _( "No coupled tracks." ) );
    }

    m_wRx->DeleteAllItems();

    for( const nlohmann::json& x : r.value( "receivers", nlohmann::json::array() ) )
    {
        long i = m_wRx->InsertItem( m_wRx->GetItemCount(), jsText( x["pin"] ) );
        m_wRx->SetItem( i, 1, fmtJ( x["delay_rise_ns"] ) + wxS( " / " ) + fmtJ( x["delay_fall_ns"] ) );
        m_wRx->SetItem( i, 2, fmtJ( x["route_mm"], 2 ) + wxS( " mm, " ) + jsText( x["vias"] ) + wxS( " vias" ) );
        m_wRx->SetItem( i, 3, fmtJ( x["overshoot_v"] ) + wxS( " V" ) );
        m_wRx->SetItem( i, 4, fmtJ( x["undershoot_v"] ) + wxS( " V" ) );
        m_wRx->SetItem( i, 5, x["ringback_margin_v"].is_null() ? wxString( wxS( "-" ) ) : fmtJ( x["ringback_margin_v"] ) + wxS( " V" ) );
        m_wRx->SetItem( i, 6, fmtJ( x["settle_ns"] ) );
        m_wRx->SetItem( i, 7, x.contains( "crosstalk_mv" ) ? jsText( x["crosstalk_mv"] ) + wxS( " mV" ) : wxString() );

        if( !x.value( "ok", true ) )
            m_wRx->SetItemTextColour( i, levelColour( "error", 1 ).Darkened( 0.15 ).ToColour() );
    }

    m_wXList->DeleteAllItems();

    for( const nlohmann::json& x : r.value( "crosstalk", nlohmann::json::array() ) )
    {
        long i = m_wXList->InsertItem( m_wXList->GetItemCount(), jsText( x["aggressor"] ) );
        m_wXList->SetItem( i, 1, jsText( x["layer"] ) );
        m_wXList->SetItem( i, 2, fmtJ( x["coupled_mm"], 2 ) + wxS( " mm" ) );
        m_wXList->SetItem( i, 3, fmtJ( x["gap_mm"] ) + wxS( " mm" ) );
        m_wXList->SetItem( i, 4, fmtJ( x["kb"] ) + wxS( " / " ) + fmtJ( x["kf"] ) );
        m_wXList->SetItem( i, 5, jsText( x["next_mv"] ) + wxS( " / " ) + jsText( x["fext_mv"] ) + wxS( " mV" ) );
        m_wXList->SetItem( i, 6, jsText( x["at_receiver_mv"] ) + wxS( " mV" ) );
    }

    showSections( m_wSect, r );
    showFindings( m_wFind, r );
}


wxListCtrl* DIALOG_SIGNAL_INTEGRITY::sectionsList( const PAGE& p, int aPage )
{
    wxListCtrl* l = list( p.right, p.rightSizer, _( "Sections (driver to receiver, then branches)" ),
                          { wxS( "#" ), _( "Section" ), _( "Layer" ), _( "Length" ), _( "Width" ), _( "Z0" ), _( "Step" ),
                            _( "Delay" ), _( "From / to (mm)" ) },
                          110 );
    l->SetColumnWidth( 0, FromDIP( 34 ) );
    l->SetColumnWidth( 1, FromDIP( 120 ) );
    l->SetColumnWidth( 2, FromDIP( 110 ) );

    for( int c : { 3, 4, 5, 6, 7 } )
        l->SetColumnWidth( c, FromDIP( 72 ) );

    l->SetColumnWidth( 8, FromDIP( 210 ) );
    l->SetMinSize( wxSize( FromDIP( 300 ), FromDIP( 90 ) ) );
    l->Bind( wxEVT_LIST_ITEM_SELECTED,
             [this, aPage]( wxListEvent& e )
             {
                 const nlohmann::json& ss = m_answer[aPage].value( "sections", nlohmann::json::array() );

                 if( e.GetIndex() >= 0 && e.GetIndex() < (long) ss.size() )
                 {
                     const nlohmann::json& x = ss[e.GetIndex()];
                     focusOn( ( x["from"][0].get<double>() + x["to"][0].get<double>() ) / 2,
                              ( x["from"][1].get<double>() + x["to"][1].get<double>() ) / 2 );
                 }
             } );
    return l;
}


void DIALOG_SIGNAL_INTEGRITY::showSections( wxListCtrl* aList, const nlohmann::json& r )
{
    aList->DeleteAllItems();
    long n = 0;

    for( const nlohmann::json& x : r.value( "sections", nlohmann::json::array() ) )
    {
        std::string what = x.value( "what", std::string() );
        wxString    name = what == "part" ? wxString::Format( _( "%s in series" ), wxString::FromUTF8( x.value( "ref", std::string( "part" ) ) ) )
                                          : wxString::FromUTF8( what );

        if( x.value( "route", std::string() ) == "branch" )
            name << _( " (branch)" );

        long i = aList->InsertItem( aList->GetItemCount(), wxString::Format( wxS( "%ld" ), ++n ) );
        aList->SetItem( i, 1, name );
        aList->SetItem( i, 2, wxString::FromUTF8( x.value( "layer", std::string() ) ) );
        aList->SetItem( i, 3, fmtJ( x["len_mm"], 2 ) + wxS( " mm" ) );
        aList->SetItem( i, 4, x.contains( "width_mm" ) ? fmtJ( x["width_mm"] ) + wxS( " mm" ) : wxString() );
        aList->SetItem( i, 5, what == "part" ? wxString() : fmtJ( x["z0"], 1 ) + wxS( " Ω" ) );

        if( x.contains( "step_pct" ) )
        {
            int st = x["step_pct"].get<int>();
            aList->SetItem( i, 6, wxString::Format( wxS( "%s%d %%" ), st > 0 ? wxS( "+" ) : wxS( "" ), st ) );

            if( std::abs( st ) > 10 )
                aList->SetItemTextColour( i, levelColour( "warning", 1 ).Darkened( 0.15 ).ToColour() );
        }

        aList->SetItem( i, 7, fmtJ( x["td_ps"], 1 ) + wxS( " ps" ) );
        aList->SetItem( i, 8, fmtJ( x["from"][0], 2 ) + wxS( ", " ) + fmtJ( x["from"][1], 2 ) + wxS( "  to  " )
                                  + fmtJ( x["to"][0], 2 ) + wxS( ", " ) + fmtJ( x["to"][1], 2 ) );
    }

    if( r.contains( "more_sections" ) )
        aList->SetItem( aList->InsertItem( aList->GetItemCount(), wxString() ), 1,
                        wxString::Format( _( "%s more" ), jsText( r["more_sections"] ) ) );
}


void DIALOG_SIGNAL_INTEGRITY::showChannel( const nlohmann::json& r )
{
    wxString html;
    bool     ok = r.value( "ok", false );
    html << wxS( "<b><font color='" ) << ( ok ? wxS( "#2a8a3a" ) : wxS( "#cc3333" ) ) << wxS( "'>" )
         << ( ok ? _( "Passes the mask" ) : _( "Fails the mask" ) ) << wxS( "</font></b>" );

    for( const nlohmann::json& t : r.value( "summary", nlohmann::json::array() ) )
        html << wxS( "<div>" ) << esc( t.get<std::string>() ) << wxS( "</div>" );

    const nlohmann::json& eq = r["equalisation"];
    wxString              ffe, dfe;

    for( const nlohmann::json& x : eq.value( "ffe", nlohmann::json::array() ) )
        ffe << ( ffe.IsEmpty() ? wxS( "" ) : wxS( " / " ) ) << jsText( x );

    for( const nlohmann::json& x : eq.value( "dfe", nlohmann::json::array() ) )
        dfe << ( dfe.IsEmpty() ? wxS( "" ) : wxS( " / " ) ) << fmtJ( x.get<double>() * 1000, 1 );

    html << wxS( "<div>" )
         << wxString::Format( _( "Equalisation: FFE %s, CTLE %s dB, DFE %s." ), ffe, jsText( eq["ctle_db"] ),
                              dfe.IsEmpty() ? _( "off" ) : dfe + wxS( " mV" ) )
         << wxS( "</div>" );
    setSummary( html );

    if( r.contains( "density" ) )
    {
        const nlohmann::json& d = r["density"];
        const nlohmann::json& e = r["eye"];
        const nlohmann::json& mk = r["mask"];
        double                ui = r.value( "ui_ps", 1.0 );
        SI_PLOT_PANEL::EYE_INFO info;
        std::string           partner = r.value( "partner", std::string() );
        std::string           title = r.value( "net", std::string() ) + ( partner.empty() ? "" : " / " + partner ) + ": eye at "
                            + r.value( "receiver", std::string() );
        std::vector<std::string> sub;
        sub.push_back( Js( r.value( "rate_gbps", 0.0 ) ) + " Gb/s" );

        for( const char* key : { "interface", "termination" } )
            if( !r.value( key, std::string() ).empty() )
                sub.push_back( r.value( key, std::string() ) );

        const nlohmann::json& eq = r["equalisation"];
        std::vector<std::string> eqs;

        if( eq["ffe"].size() > 1 )
        {
            std::string f = "FFE ";

            for( size_t i = 0; i < eq["ffe"].size(); i++ )
                f += ( i ? " / " : "" ) + Js( eq["ffe"][i].get<double>() );

            eqs.push_back( f );
        }

        if( eq.value( "ctle_db", 0.0 ) )
            eqs.push_back( "CTLE " + Js( eq.value( "ctle_db", 0.0 ) ) + " dB" );

        if( !eq["dfe"].empty() )
            eqs.push_back( "DFE " + std::to_string( eq["dfe"].size() ) + " taps" );

        std::string eqText;

        for( size_t i = 0; i < eqs.size(); i++ )
            eqText += ( i ? ", " : "" ) + eqs[i];

        sub.push_back( eqText.empty() ? "no equalisation" : eqText );

        for( size_t i = 0; i < sub.size(); i++ )
            info.subtitle += ( i ? ", " : "" ) + sub[i];

        info.uiPs = ui ? ui : 1;
        info.offsetMv = r.value( "offset_mv", 0.0 );
        info.heightMv = e.value( "height_mv", 0.0 );
        info.heightAtBerMv = e.value( "height_at_ber_mv", 0.0 );
        info.widthUi = e.value( "width_ui", 0.0 );
        info.widthAtBerUi = e.value( "width_at_ber_ui", 0.0 );
        info.levelMv[0] = e["level_mv"][0].get<double>();
        info.levelMv[1] = e["level_mv"][1].get<double>();
        info.marginMv = r["margin"].value( "height_mv", 0.0 );
        info.marginUi = r["margin"].value( "width_ui", 0.0 );
        info.differential = r.value( "differential", false );

        m_cEye->SetEye( d.value( "nx", 0 ), d.value( "ny", 0 ), d.value( "v0", 0.0 ), d.value( "v1", 1.0 ),
                        numbers( d["counts"] ), 1 + e.value( "centre_ps", 0.0 ) / info.uiPs,
                        mk.value( "width_ui", 0.0 ) / 2, mk.value( "height_mv", 0.0 ) / 2000, r.value( "pass", false ),
                        title, info );
    }

    showSections( m_cSect, r );
    showFindings( m_cFind, r );
}


void DIALOG_SIGNAL_INTEGRITY::showDdr( const nlohmann::json& r )
{
    wxString html;
    bool     ok = r.value( "ok", false );
    html << wxS( "<b><font color='" ) << ( ok ? wxS( "#2a8a3a" ) : wxS( "#cc3333" ) ) << wxS( "'>" )
         << ( ok ? _( "Timing met" ) : _( "Timing fails" ) ) << wxS( "</font></b>" );

    for( const nlohmann::json& t : r.value( "summary", nlohmann::json::array() ) )
        html << wxS( "<div>" ) << esc( t.get<std::string>() ) << wxS( "</div>" );

    const nlohmann::json& t = r["timing"];
    html << wxS( "<div><font color='#888888'>" ) << wxS( "tDS " ) << jsText( t["t_ds_ps"] ) << wxS( " / tDH " )
         << jsText( t["t_dh_ps"] ) << wxS( " / tIS " ) << jsText( t["t_is_ps"] ) << wxS( " / tIH " ) << jsText( t["t_ih_ps"] )
         << wxS( " ps" );

    if( t.contains( "dq_mask_ui" ) && t["dq_mask_ui"].is_number() && t["dq_mask_ui"].get<double>() != 0 )
        html << wxS( ", DQ mask " ) << jsText( t["dq_mask_ui"] ) << wxS( " UI" );

    html << wxS( ": " ) << esc( t.value( "source", std::string() ) ) << wxS( "</font></div>" );
    setSummary( html );

    m_dChecks->DeleteAllItems();

    for( const nlohmann::json& c : r.value( "checks", nlohmann::json::array() ) )
    {
        bool cok = c.value( "ok", false );
        long i = m_dChecks->InsertItem( m_dChecks->GetItemCount(), cok ? _( "OK" ) : _( "Fails" ) );
        m_dChecks->SetItem( i, 1, jsText( c["check"] ) );
        m_dChecks->SetItem( i, 2, jsText( c["group"] ) );
        m_dChecks->SetItem( i, 3, c.contains( "memory" ) ? jsText( c["memory"] ) : wxString() );
        m_dChecks->SetItem( i, 4, jsText( c["value_ps"] ) + wxS( " ps" ) );
        m_dChecks->SetItem( i, 5, fmtJ( c["limit_ps"], 1 ) + wxS( " ps" ) );
        m_dChecks->SetItem( i, 6, jsText( c["margin_ps"] ) + wxS( " ps" ) );
        m_dChecks->SetItem( i, 7, c.contains( "worst" ) ? jsText( c["worst"] ) : wxString() );

        if( !cok )
            m_dChecks->SetItemTextColour( i, levelColour( "error", 1 ).Darkened( 0.15 ).ToColour() );
    }

    m_dNets->DeleteAllItems();

    for( const nlohmann::json& n : r.value( "nets", nlohmann::json::array() ) )
    {
        long     i = m_dNets->InsertItem( m_dNets->GetItemCount(), jsText( n["net"] ) );
        wxString group = jsText( n["group"] );

        if( n.contains( "lane" ) )
            group << wxS( " " ) << jsText( n["lane"] );

        wxString mm;

        for( const nlohmann::json& x : n.value( "route_mm", nlohmann::json::array() ) )
            mm << ( mm.IsEmpty() ? wxS( "" ) : wxS( ", " ) ) << jsText( x );

        m_dNets->SetItem( i, 1, group );
        m_dNets->SetItem( i, 2, jsText( n["flight_ns"] ) );
        m_dNets->SetItem( i, 3, mm );
    }

    showFindings( m_dFind, r );
}


DIALOG_SIGNAL_INTEGRITY::DIALOG_SIGNAL_INTEGRITY( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Signal Integrity" ), false, _( "Checks" ) )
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

    // the simulation pages, as the web editor's dialog
    buildWaveform( addPage( _( "Waveform" ) ) );
    buildChannel( addPage( _( "Eye / Channel" ) ) );
    buildDdr( addPage( _( "DDR Timing" ) ) );
    fillNets();

    {
        nlohmann::json files = modelFiles();
        m_amiFiles.clear();
        m_tsFiles.clear();
        static const std::regex amiRe( R"(\.ami$)", std::regex::icase );

        for( auto it = files.begin(); it != files.end(); ++it )
            ( std::regex_search( it.key(), amiRe ) ? m_amiFiles : m_tsFiles )
                    .push_back( it.key() );

        for( wxChoice* c : { m_cTxAmi, m_cRxAmi, m_cTouchstone } )
            c->Append( _( "(none)" ) );

        for( const std::string& f : m_amiFiles )
        {
            m_cTxAmi->Append( wxString::FromUTF8( f ) );
            m_cRxAmi->Append( wxString::FromUTF8( f ) );
        }

        for( const std::string& f : m_tsFiles )
        {
            if( !std::regex_search( f, std::regex( R"(\.ibs$)", std::regex::icase ) ) )
                m_cTouchstone->Append( wxString::FromUTF8( f ) );
        }

        for( auto [c, saved] : { std::make_pair( m_cTxAmi, s_channel.tx ), std::make_pair( m_cRxAmi, s_channel.rx ),
                                 std::make_pair( m_cTouchstone, s_channel.ts ) } )
        {
            int i = saved.empty() ? wxNOT_FOUND : c->FindString( wxString::FromUTF8( saved ), true );
            c->SetSelection( i == wxNOT_FOUND ? 0 : i );
        }
    }

    for( const PAGE& pg : m_pages )
        pg.left->SetMinSize( wxSize( FromDIP( 380 ), -1 ) );

    for( size_t i = WAVEFORM; i < m_pages.size(); i++ )
    {
        m_pages[i].summary->SetPage( wxS( "<html><body>" )
                                     + ( i == WAVEFORM ? _( "Choose a routed net and run." )
                                         : i == CHANNEL ? _( "Choose the net (a pair's positive net) and run." )
                                                        : _( "Run to find the memory bus and check its timing." ) )
                                     + wxS( "</body></html>" ) );
    }

    finishDialogSettings();
    SetSize( FromDIP( wxSize( 1120, 860 ) ) );

    // as the web editor's dialog, the check runs when it opens
    CallAfter( [this]()
               {
                   pageChanged();
                   run();
               } );
}


std::function<void()> DIALOG_SIGNAL_INTEGRITY::prepareRun( wxString& aError )
{
    m_runPage = page();

    if( m_runPage != CHECKS )
    {
        nlohmann::json a;

        if( m_runPage == WAVEFORM )
        {
            s_wave.net = netOf( m_wNet );

            if( s_wave.net.empty() )
            {
                aError = _( "Choose the net." );
                return {};
            }

            s_wave.driver = m_wDriver->GetValue();
            s_wave.models = m_wModels->GetValue();
            s_wave.freq = numOf( m_wFreq, 0 );
            s_wave.crosstalk = m_wXtalk->GetValue();
            s_wave.corner = std::max( 0, m_wCorner->GetSelection() );

            a = { { "kind", "si_waveform" }, { "net", s_wave.net }, { "crosstalk", s_wave.crosstalk },
                  { "corner", CORNERS[s_wave.corner] }, { "waves", true } };

            wxString driver = s_wave.driver.Strip( wxString::both );

            if( !driver.IsEmpty() )
                a["driver"] = driver.ToStdString( wxConvUTF8 );

            if( s_wave.freq > 0 )
                a["freq_mhz"] = s_wave.freq;

            nlohmann::json models = parseModels( s_wave.models );

            if( !models.is_null() )
                a["models"] = models;
        }
        else if( m_runPage == CHANNEL )
        {
            int ts = m_cTouchstone->GetSelection();
            s_channel.ts = ts > 0 ? m_cTouchstone->GetString( ts ).ToStdString( wxConvUTF8 ) : std::string();
            s_channel.net = netOf( m_cNet );

            if( s_channel.net.empty() && s_channel.ts.empty() )
            {
                aError = _( "Choose the net or a Touchstone file." );
                return {};
            }

            s_channel.rate = numOf( m_cRate, 0 );
            s_channel.ffe = m_cFfe->GetValue();
            s_channel.ctle = m_cCtle->GetValue();
            s_channel.dfe = numOf( m_cDfe, 0 );
            s_channel.tx = m_cTxAmi->GetSelection() > 0 ? m_cTxAmi->GetStringSelection().ToStdString( wxConvUTF8 ) : "";
            s_channel.rx = m_cRxAmi->GetSelection() > 0 ? m_cRxAmi->GetStringSelection().ToStdString( wxConvUTF8 ) : "";
            s_channel.models = m_cModels->GetValue();
            s_channel.rj = numOf( m_cRj, 0 );

            a = { { "kind", "si_channel" }, { "waves", true } };

            if( !s_channel.ts.empty() )
                a["touchstone"] = s_channel.ts;
            else
                a["net"] = s_channel.net;

            if( s_channel.rate > 0 )
                a["rate_gbps"] = s_channel.rate;

            wxString f = s_channel.ffe.Strip( wxString::both );
            wxString c = s_channel.ctle.Strip( wxString::both );

            if( f == wxS( "auto" ) )
            {
                a["ffe"] = "auto";
            }
            else if( !f.IsEmpty() )
            {
                nlohmann::json taps = nlohmann::json::array();
                f.Replace( wxS( "," ), wxS( " " ) );

                for( const wxString& t : wxSplit( f, ' ' ) )
                {
                    double v;

                    if( !t.IsEmpty() && t.ToCDouble( &v ) && std::isfinite( v ) )
                        taps.push_back( v );
                }

                a["ffe"] = taps;
            }

            double ctle;

            if( c == wxS( "auto" ) )
                a["ctle_db"] = "auto";
            else if( !c.IsEmpty() && c.ToCDouble( &ctle ) )
                a["ctle_db"] = ctle;

            if( s_channel.dfe > 0 )
                a["dfe_taps"] = s_channel.dfe;

            if( !s_channel.tx.empty() )
                a["tx_ami"] = s_channel.tx;

            if( !s_channel.rx.empty() )
                a["rx_ami"] = s_channel.rx;

            if( s_channel.rj > 0 )
                a["rj_ps"] = s_channel.rj;

            nlohmann::json models = parseModels( s_channel.models );

            if( !models.is_null() )
                a["models"] = models;
        }
        else
        {
            s_ddr.family = std::max( 0, m_dFamily->GetSelection() );
            s_ddr.rate = numOf( m_dRate, 0 );
            s_ddr.controller = m_dController->GetValue();
            s_ddr.memories = m_dMemories->GetValue();
            s_ddr.models = m_dModels->GetValue();
            s_ddr.simulate = m_dSimulate->GetValue();

            a = { { "kind", "ddr_timing" }, { "simulate", s_ddr.simulate } };

            if( s_ddr.family > 0 )
                a["family"] = FAMILIES[s_ddr.family];

            if( s_ddr.rate > 0 )
                a["rate_mts"] = s_ddr.rate;

            wxString ctl = s_ddr.controller.Strip( wxString::both );

            if( !ctl.IsEmpty() )
                a["controller"] = ctl.ToStdString( wxConvUTF8 );

            wxString mems = s_ddr.memories;
            mems.Replace( wxS( "," ), wxS( " " ) );
            nlohmann::json list = nlohmann::json::array();

            for( const wxString& m : wxSplit( mems, ' ' ) )
            {
                if( !m.Strip( wxString::both ).IsEmpty() )
                    list.push_back( m.Strip( wxString::both ).ToStdString( wxConvUTF8 ) );
            }

            if( !list.empty() )
                a["memories"] = list;

            nlohmann::json models = parseModels( s_ddr.models );

            if( !models.is_null() )
                a["models"] = models;
        }

        a["files"] = modelFiles();
        m_request = a;
        m_phys = ReadBoard( m_frame->GetBoard() );
        m_answer[m_runPage] = nlohmann::json();
        m_marks[m_runPage].clear();
        int pg = m_runPage;

        return [this, pg]()
        {
            nlohmann::json r = RunAnalysisJson( *m_phys, m_request );

            if( r.contains( "error" ) )
                throw std::runtime_error( r["error"].get<std::string>() );

            m_answer[pg] = std::move( r );
        };
    }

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
    if( m_runPage != CHECKS )
    {
        const nlohmann::json& r = m_answer[m_runPage];
        auto&                 marks = m_marks[m_runPage];

        for( const nlohmann::json& f : r.value( "findings", nlohmann::json::array() ) )
        {
            if( f.contains( "at" ) && f["at"].is_array() && f["at"].size() == 2 )
                marks.push_back( { PT{ f["at"][0].get<double>(), f["at"][1].get<double>() }, f.value( "level", std::string( "note" ) ) } );
        }

        for( const nlohmann::json& x : r.value( "crosstalk", nlohmann::json::array() ) )
        {
            if( x.contains( "at" ) && x["at"].is_array() && x["at"].size() == 2 )
                marks.push_back( { PT{ x["at"][0].get<double>(), x["at"][1].get<double>() }, "note" } );
        }

        if( m_runPage == WAVEFORM )
            showWaveform( r );
        else if( m_runPage == CHANNEL )
            showChannel( r );
        else
            showDdr( r );

        restyle();
        return;
    }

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


void DIALOG_SIGNAL_INTEGRITY::pageChanged()
{
    m_backdrillButton->Show( page() == CHECKS );
    Layout();
}


void DIALOG_SIGNAL_INTEGRITY::restyle()
{
    std::vector<ANALYSIS_OVERLAY::PIN> pins;

    if( page() != CHECKS )
    {
        for( const auto& [at, level] : m_marks[page()] )
            pins.push_back( { at.x, at.y, 0.5, 0.08, levelColour( level, 0.85 ), true } );

        setPins( std::move( pins ) );
        return;
    }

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
