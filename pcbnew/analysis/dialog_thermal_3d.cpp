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

#include "dialog_thermal_3d.h"

#include <algorithm>
#include <cmath>
#include <regex>

#include <board.h>
#include <pcb_edit_frame.h>
#include <widgets/html_window.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/dcbuffer.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/graphics.h>
#include <wx/listctrl.h>
#include <wx/notebook.h>
#include <wx/panel.h>
#include <wx/sizer.h>
#include <wx/statbox.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>
#include <wx/tokenzr.h>

using namespace ANALYSIS;
using nlohmann::json;

namespace
{

struct T3_SAVED
{
    wxString powers, rails, heatsinks, clamps, insulate, heights, limits, sweepValues = wxS( "25, 40, 55, 70" );
    bool     couple = true, coldPlate = false, show = true;
    double   ambient = 25, airflow = 0, plateTemp = 25, boardMax = 105;
    int      flowDir = 0, orientation = 0, plateSide = 0, resolution = 1, bodies = 0, sweepParam = 0;
} s_t3;


/// "U1=0.8, U3=250mW" as a JSON object, an m before W or A dividing by 1000.
json parseMap( const wxString& aText, const std::string& aUnit )
{
    json        out = json::object();
    std::string unit = aUnit == "C" ? "°?C" : aUnit == "K/W" ? "K/W" : aUnit;
    std::regex  re( R"(^\s*([^=:,;\s]+)\s*[=:]\s*([\d.eE+-]+)\s*(m?)\s*(?:)" + unit + R"()?\s*$)", std::regex::icase );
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

            if( m[3].length() && ( aUnit == "W" || aUnit == "A" ) )
                v *= 1e-3;

            if( std::isfinite( v ) )
                out[m[1].str()] = v;
        }

        start = end + 1;
    }

    return out;
}


wxString num( const json& j, int aDecimals = 1, const char* aUnit = "" )
{
    if( !j.is_number() )
        return wxEmptyString;

    return wxString::FromUTF8( Num( j.get<double>(), aDecimals ) + aUnit );
}


void rampRgb( double u, unsigned char& r, unsigned char& g, unsigned char& b )
{
    Ramp( std::max( 0.0, std::min( 1.0, std::isfinite( u ) ? u : 0.0 ) ), r, g, b );
}


LAYER_MAP mapOf( const json& j )
{
    LAYER_MAP m;
    m.layer = j.value( "layer", std::string() );
    m.x0 = j.value( "x0", 0.0 );
    m.y0 = j.value( "y0", 0.0 );
    m.h = j.value( "h", 1.0 );
    m.nx = j.value( "nx", 0 );
    m.ny = j.value( "ny", 0 );

    for( const json& v : j["v"] )
        m.v.push_back( v.is_number() ? (float) v.get<double>() : NAN );

    return m;
}

} // namespace


/// The board and its parts drawn from an angle, coloured by temperature; drag to turn it.
class THERMAL_VIEW_PANEL : public wxPanel
{
public:
    THERMAL_VIEW_PANEL( wxWindow* aParent ) :
            wxPanel( aParent, wxID_ANY, wxDefaultPosition, wxSize( -1, 380 ), wxFULL_REPAINT_ON_RESIZE )
    {
        SetBackgroundStyle( wxBG_STYLE_PAINT );
        Bind( wxEVT_PAINT, &THERMAL_VIEW_PANEL::onPaint, this );
        Bind( wxEVT_LEFT_DOWN, [this]( wxMouseEvent& e ) { m_drag = e.GetPosition(); m_dragging = true; CaptureMouse(); } );
        Bind( wxEVT_LEFT_UP, [this]( wxMouseEvent& ) { m_dragging = false; if( HasCapture() ) ReleaseMouse(); } );
        Bind( wxEVT_MOUSE_CAPTURE_LOST, [this]( wxMouseCaptureLostEvent& ) { m_dragging = false; } );
        Bind( wxEVT_MOTION,
              [this]( wxMouseEvent& e )
              {
                  if( !m_dragging )
                      return;

                  m_az += ( e.GetPosition().x - m_drag.x ) * 0.01;
                  m_el = std::max( -1.5, std::min( 1.5, m_el + ( e.GetPosition().y - m_drag.y ) * 0.01 ) );
                  m_drag = e.GetPosition();
                  Refresh();
              } );
    }

    void Set( const json& aRes, const std::vector<LAYER_MAP>& aMaps, double aLo, double aHi )
    {
        m_res = aRes;
        m_maps = aMaps;
        m_lo = aLo;
        m_hi = aHi;
        Refresh();
    }

private:
    void onPaint( wxPaintEvent& )
    {
        wxAutoBufferedPaintDC dc( this );
        dc.SetBackground( wxBrush( wxColour( 24, 24, 24 ) ) );
        dc.Clear();
        std::unique_ptr<wxGraphicsContext> g( wxGraphicsContext::Create( dc ) );

        if( !g || m_maps.empty() )
            return;

        const LAYER_MAP* top = nullptr;
        const LAYER_MAP* bot = nullptr;

        for( const LAYER_MAP& m : m_maps )
        {
            if( m.layer == "Top surface" )
                top = &m;
            else if( m.layer == "Bottom surface" )
                bot = &m;
        }

        const LAYER_MAP& base = top ? *top : m_maps.front();
        double x0 = base.x0, y0 = base.y0, x1 = base.x0 + base.nx * base.h, y1 = base.y0 + base.ny * base.h;
        double cx = ( x0 + x1 ) / 2, cy = ( y0 + y1 ) / 2, thick = 1.6;
        double ca = std::cos( m_az ), sa = std::sin( m_az ), ce = std::cos( m_el ), se = std::sin( m_el );
        wxSize sz = GetClientSize();
        double s = std::min( sz.x, sz.y ) / ( std::max( x1 - x0, y1 - y0 ) * 1.25 );

        auto proj = [&]( double x, double y, double z, double& sx, double& sy ) -> double
        {
            double X = ( x - cx ) * ca - ( y - cy ) * sa, Y = ( x - cx ) * sa + ( y - cy ) * ca;
            sx = sz.x / 2.0 + X * s;
            sy = sz.y / 2.0 + ( Y * se - z * ce ) * s;
            return Y * ce + z * se;
        };

        auto colour = [&]( double t, double shade ) -> wxColour
        {
            unsigned char r, gg, b;
            rampRgb( ( t - m_lo ) / std::max( 1e-9, m_hi - m_lo ), r, gg, b );
            return wxColour( (unsigned char) ( r * shade ), (unsigned char) ( gg * shade ), (unsigned char) ( b * shade ) );
        };

        bool             seeTop = se >= 0;
        const LAYER_MAP* surf = seeTop ? top : bot;
        double           zS = seeTop ? 0 : -thick;

        if( surf && surf->nx > 0 && surf->ny > 0 )
        {
            wxImage img( surf->nx, surf->ny );
            img.InitAlpha();

            for( int j = 0; j < surf->ny; j++ )
            {
                for( int i = 0; i < surf->nx; i++ )
                {
                    float v = surf->v[(size_t) j * surf->nx + i];
                    unsigned char r = 0, gg = 0, b = 0;

                    if( std::isfinite( v ) )
                        rampRgb( ( v - m_lo ) / std::max( 1e-9, m_hi - m_lo ), r, gg, b );

                    img.SetRGB( i, j, r, gg, b );
                    img.SetAlpha( i, j, std::isfinite( v ) ? 255 : 0 );
                }
            }

            double ax, ay, bx, by, cx2, cy2;
            proj( x0, y0, zS, ax, ay );
            proj( x1, y0, zS, bx, by );
            proj( x0, y1, zS, cx2, cy2 );
            wxGraphicsBitmap bmp = g->CreateBitmapFromImage( img );
            g->PushState();
            wxGraphicsMatrix mx = g->CreateMatrix( ( bx - ax ) / surf->nx, ( by - ay ) / surf->nx, ( cx2 - ax ) / surf->ny,
                                                   ( cy2 - ay ) / surf->ny, ax, ay );
            g->ConcatTransform( mx );
            g->DrawBitmap( bmp, 0, 0, surf->nx, surf->ny );
            g->PopState();
        }

        struct FACE
        {
            std::vector<std::array<double, 3>> pts;
            wxColour                           c;
            double                             depth = 0;
        };

        std::vector<FACE> faces;

        if( m_res.contains( "view" ) )
        {
            for( const json& v : m_res["view"] )
            {
                bool back = v.value( "back", false );

                if( back == seeTop )
                    continue;

                double pcx = v["c"][0], pcy = v["c"][1], ux = v["u"][0], uy = v["u"][1];
                double hu = v["hu"], hv = v["hv"], z0 = v["z0"], z1 = v["z1"];
                double tTop = v["top_c"], tMax = v["max_c"];
                double za = back ? -thick - z0 : z0, zb = back ? -thick - z1 : z1;
                double vx = -uy, vy = ux;
                double ring[4][2] = { { -hu, -hv }, { hu, -hv }, { hu, hv }, { -hu, hv } };

                auto corner = [&]( double a, double b, double z ) -> std::array<double, 3>
                {
                    return { pcx + a * ux + b * vx, pcy + a * uy + b * vy, z };
                };

                FACE cap;

                for( auto& rr : ring )
                    cap.pts.push_back( corner( rr[0], rr[1], zb ) );

                cap.c = colour( tTop, 1 );
                faces.push_back( cap );

                for( int i = 0; i < 4; i++ )
                {
                    FACE side;
                    side.pts = { corner( ring[i][0], ring[i][1], za ), corner( ring[( i + 1 ) % 4][0], ring[( i + 1 ) % 4][1], za ),
                                 corner( ring[( i + 1 ) % 4][0], ring[( i + 1 ) % 4][1], zb ), corner( ring[i][0], ring[i][1], zb ) };
                    side.c = colour( ( tTop + tMax ) / 2, 0.82 );
                    faces.push_back( side );
                }
            }
        }

        for( FACE& f : faces )
        {
            double d = 0, sx, sy;

            for( const auto& p : f.pts )
                d += proj( p[0], p[1], p[2], sx, sy );

            f.depth = d / f.pts.size();
        }

        std::sort( faces.begin(), faces.end(), []( const FACE& a, const FACE& b ) { return a.depth < b.depth; } );
        g->SetPen( wxPen( wxColour( 0, 0, 0, 90 ), 1 ) );

        for( const FACE& f : faces )
        {
            wxGraphicsPath path = g->CreatePath();

            for( size_t i = 0; i < f.pts.size(); i++ )
            {
                double sx, sy;
                proj( f.pts[i][0], f.pts[i][1], f.pts[i][2], sx, sy );

                if( i == 0 )
                    path.MoveToPoint( sx, sy );
                else
                    path.AddLineToPoint( sx, sy );
            }

            path.CloseSubpath();
            g->SetBrush( wxBrush( f.c ) );
            g->DrawPath( path );
        }

        // the colour scale
        int bh = std::min( 200, sz.y - 40 ), bxs = sz.x - 54, bys = 20;

        for( int i = 0; i < bh; i++ )
        {
            unsigned char r, gg, b;
            rampRgb( 1.0 - (double) i / bh, r, gg, b );
            g->SetPen( wxPen( wxColour( r, gg, b ), 1 ) );
            g->StrokeLine( bxs, bys + i, bxs + 12, bys + i );
        }

        g->SetFont( GetFont(), wxColour( 220, 220, 220 ) );
        g->DrawText( wxString::FromUTF8( Num( m_hi, 1 ) + " °C" ), bxs - 6, bys - 16 );
        g->DrawText( wxString::FromUTF8( Num( m_lo, 1 ) + " °C" ), bxs - 6, bys + bh + 2 );
    }

    json                   m_res;
    std::vector<LAYER_MAP> m_maps;
    double                 m_lo = 25, m_hi = 26, m_az = -0.6, m_el = 0.75;
    wxPoint                m_drag;
    bool                   m_dragging = false;
};


DIALOG_THERMAL_3D::DIALOG_THERMAL_3D( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "3D Thermal Simulation" ) )
{
    // the parts' power and limits and the rails' currents, worked out from the design and the parts' datasheets
    wxStaticBoxSizer* heatParts = box( m_left, m_leftSizer, _( "Heat sources" ) );
    wxStaticBoxSizer* heat = box( m_left, m_leftSizer, _( "Rail currents" ) );
    m_heat = std::make_unique<ANALYSIS::HEAT_INPUTS_PANEL>( this, aFrame->GetBoard(), heatParts->GetStaticBox(), heatParts,
                                                             heat->GetStaticBox(), heat,
                                                             [this]( double x, double y ) { focusOn( x, y ); } );
    m_couple = new wxCheckBox( heat->GetStaticBox(), wxID_ANY, _( "Couple with the DC drop" ) );
    m_couple->SetValue( s_t3.couple );
    heat->Add( m_couple, 0, wxALL, 4 );

    wxStaticBoxSizer* air = box( m_left, m_leftSizer, _( "Air" ) );
    m_ambient = textRow( m_left, air, _( "Ambient (°C):" ), wxString::FromUTF8( Num( s_t3.ambient ) ) );
    m_airflow = textRow( m_left, air, _( "Airflow (m/s, 0 still):" ), wxString::FromUTF8( Num( s_t3.airflow ) ) );
    m_flowDir = choiceRow( m_left, air, _( "Airflow direction:" ) );
    m_flowDir->Append( wxArrayString{ _( "Along x" ), _( "Along y" ) } );
    m_flowDir->SetSelection( s_t3.flowDir );
    m_orientation = choiceRow( m_left, air, _( "Board:" ) );
    m_orientation->Append( wxArrayString{ _( "Flat (components up)" ), _( "Standing (top edge up)" ) } );
    m_orientation->SetSelection( s_t3.orientation );

    wxStaticBoxSizer* cool = box( m_left, m_leftSizer, _( "Cooling" ) );
    m_heatsinks = textRow( m_left, cool, _( "Heatsinks:" ), s_t3.heatsinks, _( "U1=12 (K/W to the air)" ) );
    m_coldPlate = new wxCheckBox( cool->GetStaticBox(), wxID_ANY, _( "Cold plate" ) );
    m_coldPlate->SetValue( s_t3.coldPlate );
    cool->Add( m_coldPlate, 0, wxALL, 4 );
    m_plateSide = choiceRow( m_left, cool, _( "Plate side:" ) );
    m_plateSide->Append( wxArrayString{ _( "Under the board" ), _( "Over the board" ) } );
    m_plateSide->SetSelection( s_t3.plateSide );
    m_plateTemp = textRow( m_left, cool, _( "Plate (°C):" ), wxString::FromUTF8( Num( s_t3.plateTemp ) ) );
    m_clamps = textRow( m_left, cool, _( "Clamps:" ), s_t3.clamps, _( "x y r °C; ... (mounting holes to a chassis)" ) );
    m_insulate = textRow( m_left, cool, _( "Insulated faces:" ), s_t3.insulate, _( "bottom (an insulated face)" ) );

    wxStaticBoxSizer* model = box( m_left, m_leftSizer, _( "Model" ) );
    m_resolution = choiceRow( m_left, model, _( "Resolution:" ) );
    m_resolution->Append( wxArrayString{ _( "Coarse (fast)" ), _( "Normal" ), _( "Fine" ), _( "Extra fine (slow)" ) } );
    m_resolution->SetSelection( s_t3.resolution );
    m_bodies = choiceRow( m_left, model, _( "Bodies:" ) );
    m_bodies->Append( wxArrayString{ _( "Every part's body" ), _( "Only the parts that make heat" ) } );
    m_bodies->SetSelection( s_t3.bodies );
    m_heights = textRow( m_left, model, _( "Heights:" ), s_t3.heights, _( "J1=8.5 (mm, else Height field or 3D model)" ) );

    wxStaticBoxSizer* limits = box( m_left, m_leftSizer, _( "Limits" ) );
    m_boardMax = textRow( m_left, limits, _( "Board (°C):" ), wxString::FromUTF8( Num( s_t3.boardMax ) ) );

    wxStaticBoxSizer* map = box( m_left, m_leftSizer, _( "Map" ) );
    m_layer = choiceRow( m_left, map, _( "Layer:" ) );
    m_layer->Append( _( "(after a run)" ) );
    m_layer->SetSelection( 0 );
    m_showOnBoard = new wxCheckBox( map->GetStaticBox(), wxID_ANY, _( "Show the map on the board" ) );
    m_showOnBoard->SetValue( s_t3.show );
    map->Add( m_showOnBoard, 0, wxALL, 4 );

    wxBoxSizer* files = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   vtk = new wxButton( m_left, wxID_ANY, _( "Export VTK..." ) );
    wxButton*   report = new wxButton( m_left, wxID_ANY, _( "Save Report..." ) );
    files->Add( vtk, 0, wxALL, 3 );
    files->Add( report, 0, wxALL, 3 );
    m_leftSizer->Add( files, 0, wxALL, 2 );

    note( m_left, m_leftSizer,
          _( "The board and its parts are solved in 3D for their steady temperature. Every copper layer is a slab of "
             "its own thickness whose copper follows the pours, pads and tracks; the laminate and the via barrels join "
             "them. Each part stands on its joints as a body from its Height field, 3D model or class, with its package "
             "inside (the die on its paddle, lead frame or substrate, the mould, the leads, the solder, the air under "
             "it). Heat goes into the die; every free face loses heat to the air by natural or forced convection and "
             "radiation, or to a heatsink, cold plate or clamp you give. Fill the zones first." ) );

    // the pages under the map: parts, 3D view, coupling with what-if powers, sweep
    wxNotebook* book = new wxNotebook( m_right, wxID_ANY );
    m_rightSizer->Add( book, 3, wxEXPAND | wxALL, 2 );

    wxPanel*    partsPage = new wxPanel( book );
    wxBoxSizer* partsSizer = new wxBoxSizer( wxVERTICAL );
    partsPage->SetSizer( partsSizer );
    m_partList = list( partsPage, partsSizer, _( "Parts" ),
                       { _( "Part" ), _( "Package" ), _( "Power" ), _( "Junction" ), _( "Case" ), _( "Board" ), _( "θJA" ),
                         _( "ΨJT" ), _( "ΨJB" ), _( "To board" ), _( "Limit" ), _( "Margin" ), wxString() },
                       200 );
    book->AddPage( partsPage, _( "Parts" ) );

    wxPanel*    viewPage = new wxPanel( book );
    wxBoxSizer* viewSizer = new wxBoxSizer( wxVERTICAL );
    viewPage->SetSizer( viewSizer );
    m_view = new THERMAL_VIEW_PANEL( viewPage );
    viewSizer->Add( m_view, 1, wxEXPAND | wxALL, 2 );
    book->AddPage( viewPage, _( "3D View" ) );

    wxPanel*    cpPage = new wxPanel( book );
    wxBoxSizer* cpSizer = new wxBoxSizer( wxVERTICAL );
    cpPage->SetSizer( cpSizer );
    m_couplingList = list( cpPage, cpSizer, _( "Rise of the row's junction per W in the column's part (K/W)" ), { _( "Part" ) }, 160 );
    wxBoxSizer* wi = new wxBoxSizer( wxHORIZONTAL );
    wi->Add( new wxStaticText( cpPage, wxID_ANY, _( "What-if power:" ) ), 0, wxALIGN_CENTER_VERTICAL | wxALL, 3 );
    m_whatIf = new wxTextCtrl( cpPage, wxID_ANY );
    m_whatIf->SetHint( _( "U1=0.5, U2=1.2 (W)" ) );
    wi->Add( m_whatIf, 1, wxALL, 3 );
    cpSizer->Add( wi, 0, wxEXPAND );
    m_whatIfOut = new wxStaticText( cpPage, wxID_ANY, wxEmptyString );
    cpSizer->Add( m_whatIfOut, 0, wxEXPAND | wxALL, 4 );
    book->AddPage( cpPage, _( "Coupling" ) );

    wxPanel*    swPage = new wxPanel( book );
    wxBoxSizer* swSizer = new wxBoxSizer( wxVERTICAL );
    swPage->SetSizer( swSizer );
    wxBoxSizer* swRow = new wxBoxSizer( wxHORIZONTAL );
    m_sweepParam = new wxChoice( swPage, wxID_ANY );
    m_sweepParam->Append( wxArrayString{ _( "Ambient (°C)" ), _( "Airflow (m/s)" ), _( "Power (x the given)" ) } );
    m_sweepParam->SetSelection( s_t3.sweepParam );
    m_sweepValues = new wxTextCtrl( swPage, wxID_ANY, s_t3.sweepValues );
    wxButton* swRun = new wxButton( swPage, wxID_ANY, _( "Run Sweep" ) );
    swRow->Add( m_sweepParam, 0, wxALL, 3 );
    swRow->Add( m_sweepValues, 1, wxALL, 3 );
    swRow->Add( swRun, 0, wxALL, 3 );
    swSizer->Add( swRow, 0, wxEXPAND );
    m_sweepList = list( swPage, swSizer, _( "Sweep" ), { _( "Value" ) }, 160 );
    book->AddPage( swPage, _( "Sweep" ) );

    m_partList->Bind( wxEVT_LIST_ITEM_SELECTED,
                      [this]( wxListEvent& e )
                      {
                          if( m_res.contains( "parts" ) && e.GetIndex() < (long) m_res["parts"].size() )
                          {
                              const json& at = m_res["parts"][e.GetIndex()]["at"];
                              focusOn( at[0].get<double>(), at[1].get<double>() );
                          }
                      } );
    m_layer->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { restyle(); } );
    m_showOnBoard->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_t3.show = m_showOnBoard->GetValue(); restyle(); } );
    m_whatIf->Bind( wxEVT_TEXT, [this]( wxCommandEvent& ) { whatIf(); } );
    swRun->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { m_mode = SWEEP; run(); } );
    vtk->Bind( wxEVT_BUTTON,
               [this]( wxCommandEvent& )
               {
                   wxFileDialog dlg( this, _( "Export the Temperature Field" ), wxEmptyString, wxS( "thermal.vtr" ),
                                     _( "VTK rectilinear grid (*.vtr)|*.vtr" ), wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

                   if( dlg.ShowModal() != wxID_OK )
                       return;

                   m_vtkPath = dlg.GetPath();
                   m_mode = VTK;
                   run();
               } );
    report->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { saveReport(); } );

    setSummary( _( "The parts' power and the rails' current are worked out from the design and its datasheets; type over any of them, then run." ) );
    finishDialogSettings();
    SetSize( FromDIP( wxSize( 1180, 860 ) ) );
}


json DIALOG_THERMAL_3D::request() const
{
    static const char* res[] = { "coarse", "normal", "fine", "extra_fine" };
    json r = { { "kind", "thermal3d" },
               { "maps", true },
               { "view", true },
               { "ambient_c", s_t3.ambient },
               { "airflow_ms", s_t3.airflow },
               { "airflow_dir", s_t3.flowDir ? "y" : "x" },
               { "orientation", s_t3.orientation ? "vertical" : "flat" },
               { "resolution", res[std::max( 0, std::min( 3, s_t3.resolution ) )] },
               { "bodies", s_t3.bodies ? "powered" : "all" },
               { "couple", s_t3.couple },
               { "board_max_c", s_t3.boardMax } };

    // the grids as they stand; before the design is read the engine works them out itself (FillAnalysisInputs)
    json powers = m_heat && m_heat->Ready() ? m_heat->Powers() : json::object();
    json rails = m_heat && m_heat->Ready() ? m_heat->Rails() : json::object();
    json limits = m_heat && m_heat->Ready() ? m_heat->Limits() : json::object();
    json heights = parseMap( s_t3.heights, "mm" );

    if( m_heat && m_heat->Ready() )
        r["auto"] = false;

    if( !powers.empty() )
        r["powers"] = powers;

    if( !rails.empty() )
        r["rails"] = rails;

    if( !limits.empty() )
        r["limits"] = limits;

    if( !heights.empty() )
        r["heights"] = heights;

    json sinks = json::array();

    for( auto& [ref, rsa] : parseMap( s_t3.heatsinks, "K/W" ).items() )
        sinks.push_back( { { "ref", ref }, { "r_sa", rsa } } );

    if( !sinks.empty() )
        r["heatsinks"] = sinks;

    if( s_t3.coldPlate )
        r["cold_plate"] = { { "side", s_t3.plateSide ? "top" : "bottom" }, { "temp_c", s_t3.plateTemp } };

    json clamps = json::array();
    wxStringTokenizer tk( s_t3.clamps, wxS( ";" ) );

    while( tk.HasMoreTokens() )
    {
        double v[4] = { NAN, NAN, 2.5, s_t3.ambient };
        wxStringTokenizer nums( tk.GetNextToken(), wxS( " ,\t" ), wxTOKEN_STRTOK );

        for( int i = 0; i < 4 && nums.HasMoreTokens(); i++ )
            nums.GetNextToken().ToCDouble( &v[i] );

        if( std::isfinite( v[0] ) && std::isfinite( v[1] ) )
            clamps.push_back( { { "x", v[0] }, { "y", v[1] }, { "r", v[2] }, { "temp_c", v[3] } } );
    }

    if( !clamps.empty() )
        r["clamps"] = clamps;

    json ins = json::array();

    if( s_t3.insulate.Contains( wxS( "bottom" ) ) )
        ins.push_back( "bottom" );

    if( s_t3.insulate.Contains( wxS( "top" ) ) )
        ins.push_back( "top" );

    if( !ins.empty() )
        r["insulate"] = ins;

    return r;
}


std::function<void()> DIALOG_THERMAL_3D::prepareRun( wxString& aError )
{
    s_t3.couple = m_couple->GetValue();
    s_t3.ambient = numOf( m_ambient, 25 );
    s_t3.airflow = std::max( 0.0, numOf( m_airflow, 0 ) );
    s_t3.flowDir = m_flowDir->GetSelection();
    s_t3.orientation = m_orientation->GetSelection();
    s_t3.heatsinks = m_heatsinks->GetValue();
    s_t3.coldPlate = m_coldPlate->GetValue();
    s_t3.plateSide = m_plateSide->GetSelection();
    s_t3.plateTemp = numOf( m_plateTemp, 25 );
    s_t3.clamps = m_clamps->GetValue();
    s_t3.insulate = m_insulate->GetValue();
    s_t3.resolution = m_resolution->GetSelection();
    s_t3.bodies = m_bodies->GetSelection();
    s_t3.heights = m_heights->GetValue();
    s_t3.boardMax = numOf( m_boardMax, 105 );
    s_t3.sweepParam = m_sweepParam->GetSelection();
    s_t3.sweepValues = m_sweepValues->GetValue();

    m_request = request();

    if( m_mode == SWEEP )
    {
        static const char* params[] = { "ambient_c", "airflow_ms", "power_scale" };
        json values = json::array();
        wxStringTokenizer tk( s_t3.sweepValues, wxS( " ,;\t" ), wxTOKEN_STRTOK );

        while( tk.HasMoreTokens() )
        {
            double v;

            if( tk.GetNextToken().ToCDouble( &v ) )
                values.push_back( v );
        }

        m_request["sweep"] = { { "param", params[std::max( 0, std::min( 2, s_t3.sweepParam ) )] }, { "values", values } };
        m_request["maps"] = false;
        m_request["view"] = false;
        m_request["coupling"] = false;
    }
    else if( m_mode == VTK )
    {
        m_request["vtk"] = true;
        m_request["maps"] = false;
        m_request["view"] = false;
        m_request["coupling"] = false;
    }

    (void) aError;
    // the board is read here, on its own thread; the solve runs off it
    m_input = std::make_unique<THERMAL3D_INPUT>( Thermal3dRead( m_frame->GetBoard() ) );
    m_outline = m_input->phys->outline;

    return [this]()
    {
        json out = Thermal3dSolve( *m_input, m_request );

        if( m_mode == SOLVE )
            m_res = std::move( out );
        else
            m_extra = std::move( out );
    };
}


void DIALOG_THERMAL_3D::showResult()
{
    MODE mode = m_mode;
    m_mode = SOLVE;

    if( mode == SWEEP )
    {
        const json& sw = m_extra["sweep"];
        m_sweepList->ClearAll();
        m_sweepList->InsertColumn( 0, _( "Value" ) );
        std::vector<std::string> refs;

        for( const json& row : sw["rows"] )
        {
            for( auto& [k, v] : row["junction_c"].items() )
            {
                if( std::find( refs.begin(), refs.end(), k ) == refs.end() )
                    refs.push_back( k );
            }
        }

        for( size_t i = 0; i < refs.size(); i++ )
            m_sweepList->InsertColumn( (long) i + 1, wxString::FromUTF8( refs[i] + " (°C)" ) );

        m_sweepList->InsertColumn( (long) refs.size() + 1, _( "Board max (°C)" ) );

        for( const json& row : sw["rows"] )
        {
            long i = m_sweepList->InsertItem( m_sweepList->GetItemCount(), num( row["value"], 3 ) );

            for( size_t k = 0; k < refs.size(); k++ )
                m_sweepList->SetItem( i, (long) k + 1, row["junction_c"].contains( refs[k] ) ? num( row["junction_c"][refs[k]] ) : wxString() );

            m_sweepList->SetItem( i, (long) refs.size() + 1, num( row["board_max_c"] ) );
        }

        if( !m_res.is_null() )
            showResult();   // the summary of the last full solve back in the result box
        else
            setSummary( _( "Sweep done: see the Sweep page." ) );

        return;
    }

    if( mode == VTK )
    {
        wxFFile f( m_vtkPath, wxS( "w" ) );

        if( f.IsOpened() && m_extra.contains( "vtk" ) )
            f.Write( wxString::FromUTF8( m_extra["vtk"].get<std::string>() ) );

        if( m_res.is_null() )
            setSummary( wxString::Format( _( "Saved %s." ), m_vtkPath ) );

        if( m_res.is_null() )
            return;
    }

    if( m_res.is_null() )
        return;

    const json& r = m_res;

    if( r.contains( "error" ) )
    {
        setSummary( wxS( "<font color='#cc3333'>" ) + esc( r["error"].get<std::string>() ) + wxS( "</font>" ) );
        return;
    }

    bool     ok = r.value( "ok", false );
    wxString html;
    html << wxS( "<b><font color='" ) << ( ok ? wxS( "#2a8a3a" ) : wxS( "#cc3333" ) ) << wxS( "'>" )
         << ( ok ? _( "Within limits" ) : _( "Too hot" ) ) << wxS( "</font></b>" );

    for( const json& t : r["summary"] )
        html << wxS( "<div>" ) << esc( t.get<std::string>() ) << wxS( "</div>" );

    for( const json& t : r["assumed"] )
        html << wxS( "<div><font color='#888888'>" ) << _( "Assumed:" ) << wxS( " " ) << esc( t.get<std::string>() ) << wxS( "</font></div>" );

    const json& gr = r["grid"];
    const json& sv = r["solver"];
    html << wxS( "<div><font color='#888888'>" )
         << wxString::Format( _( "%d x %d x %d cells (finest %s mm), %d unknowns, %d rounds with the air, %s s. Stackup: %s." ),
                              gr["nx"].get<int>(), gr["ny"].get<int>(), gr["nz"].get<int>(), num( gr["min_mm"], 3 ),
                              gr["unknowns"].get<int>(), sv["rounds"].get<int>(), num( sv["seconds"], 2 ),
                              wxString::FromUTF8( r.value( "stackup", std::string() ) ) )
         << wxS( "</font></div><br>" );

    for( const json& f : r["findings"] )
    {
        std::string lv = f.value( "level", std::string() );
        html << wxS( "<div><font color='" ) << ( lv == "error" ? wxS( "#cc3333" ) : lv == "warning" ? wxS( "#b7791f" ) : wxS( "#000000" ) )
             << wxS( "'>" ) << esc( f.value( "text", std::string() ) ) << wxS( "</font></div>" );
    }

    for( const json& t : r["notes"] )
        html << wxS( "<div><font color='#888888'>" ) << esc( t.get<std::string>() ) << wxS( "</font></div>" );

    setSummary( html );

    m_partList->DeleteAllItems();

    for( const json& p : r["parts"] )
    {
        long i = m_partList->InsertItem( m_partList->GetItemCount(), wxString::FromUTF8( p.value( "ref", std::string() ) ) );
        m_partList->SetItem( i, 1, wxString::FromUTF8( p.value( "package", std::string() ) ) );
        m_partList->SetItem( i, 2, p["watts"].get<double>() > 0 ? wxString::FromUTF8( Num( p["watts"].get<double>() * 1000, 0 ) + " mW" ) : wxString() );
        m_partList->SetItem( i, 3, p.contains( "junction_c" ) ? num( p["junction_c"], 1, " °C" ) : wxString() );
        m_partList->SetItem( i, 4, num( p["case_c"], 1, " °C" ) );
        m_partList->SetItem( i, 5, num( p["board_c"], 1, " °C" ) );

        if( p.contains( "thermal" ) )
        {
            const json& t = p["thermal"];
            m_partList->SetItem( i, 6, num( t["theta_ja"] ) );
            m_partList->SetItem( i, 7, num( t["psi_jt"] ) );
            m_partList->SetItem( i, 8, num( t["psi_jb"] ) );
            m_partList->SetItem( i, 9, num( t["to_board_pct"], 0, " %" ) );
        }

        m_partList->SetItem( i, 10, num( p["limit_c"], 0, " °C" ) );
        m_partList->SetItem( i, 11, num( p["margin_c"], 1, " K" ) );
        m_partList->SetItem( i, 12, p.value( "over", false ) ? _( "Over" ) : p["margin_c"].get<double>() < 10 ? _( "Close" ) : wxString() );
    }

    m_maps.clear();

    if( r.contains( "maps" ) )
    {
        for( const json& mp : r["maps"] )
            m_maps.push_back( mapOf( mp ) );
    }

    wxString keep = m_layer->GetSelection() != wxNOT_FOUND ? m_layer->GetStringSelection() : wxString();
    m_layer->Clear();

    for( const LAYER_MAP& mp : m_maps )
        m_layer->Append( wxString::FromUTF8( mp.layer ) );

    int pick = m_layer->FindString( keep );
    m_layer->SetSelection( pick != wxNOT_FOUND ? pick : std::max( 0, m_layer->FindString( wxS( "Top surface" ) ) ) );
    showCoupling();
    restyle();
}


void DIALOG_THERMAL_3D::restyle()
{
    if( m_res.is_null() || m_res.contains( "error" ) || m_layer->GetSelection() == wxNOT_FOUND )
    {
        setOverlay( nullptr, 0, 1, wxEmptyString, {}, {} );
        return;
    }

    double lo = m_res.value( "ambient_c", 25.0 ), hi = lo + 1;

    for( const LAYER_MAP& m : m_maps )
    {
        for( float v : m.v )
        {
            if( std::isfinite( v ) )
                hi = std::max( hi, (double) v );
        }
    }

    for( const json& p : m_res["parts"] )
    {
        if( p.contains( "junction_c" ) )
            hi = std::max( hi, p["junction_c"].get<double>() );
    }

    std::string      layer = m_layer->GetStringSelection().ToStdString();
    const LAYER_MAP* mp = nullptr;

    for( const LAYER_MAP& m : m_maps )
    {
        if( m.layer == layer )
            mp = &m;
    }

    std::vector<ANALYSIS_OVERLAY::MARK> marks;

    for( const json& p : m_res["parts"] )
    {
        if( p["watts"].get<double>() > 0 || p.value( "over", false ) )
            marks.push_back( { p["at"][0].get<double>(), p["at"][1].get<double>(), p.value( "over", false ) } );
    }

    setOverlay( mp, lo, hi, wxS( "°C" ), {}, marks );
    m_view->Set( m_res, m_maps, lo, hi );
}


void DIALOG_THERMAL_3D::showCoupling()
{
    m_couplingList->ClearAll();
    m_couplingList->InsertColumn( 0, _( "Part" ) );
    const json& c = m_res["coupling"];

    if( !c.contains( "refs" ) )
    {
        m_whatIfOut->SetLabel( _( "No part makes heat." ) );
        return;
    }

    const json& refs = c["refs"];

    for( size_t i = 0; i < refs.size(); i++ )
        m_couplingList->InsertColumn( (long) i + 1, wxString::FromUTF8( refs[i].get<std::string>() ) );

    for( size_t a = 0; a < refs.size(); a++ )
    {
        long i = m_couplingList->InsertItem( (long) a, wxString::FromUTF8( refs[a].get<std::string>() ) );

        for( size_t b = 0; b < refs.size(); b++ )
            m_couplingList->SetItem( i, (long) b + 1, num( c["k_per_w"][a][b], 2 ) );
    }

    whatIf();
}


void DIALOG_THERMAL_3D::whatIf()
{
    if( m_res.is_null() || !m_res["coupling"].contains( "refs" ) )
        return;

    const json& c = m_res["coupling"];
    const json& refs = c["refs"];
    json        given = parseMap( m_whatIf->GetValue(), "W" );
    std::vector<double> w( refs.size(), 0 );

    for( size_t i = 0; i < refs.size(); i++ )
    {
        std::string ref = refs[i];

        for( const json& p : m_res["parts"] )
        {
            if( p.value( "ref", std::string() ) == ref )
                w[i] = p["watts"].get<double>();
        }

        if( given.contains( ref ) )
            w[i] = given[ref].get<double>();
    }

    wxString out;

    for( size_t a = 0; a < refs.size(); a++ )
    {
        double t = c["offset_c"][a].get<double>();

        for( size_t b = 0; b < refs.size(); b++ )
            t += c["k_per_w"][a][b].get<double>() * w[b];

        out << ( a ? wxS( ",  " ) : wxString() ) << wxString::FromUTF8( refs[a].get<std::string>() + " " + Num( t, 1 ) + " °C" );
    }

    m_whatIfOut->SetLabel( _( "Junctions:" ) + wxS( " " ) + out );
    m_whatIfOut->Wrap( m_whatIfOut->GetParent()->GetClientSize().x - 10 );
}


void DIALOG_THERMAL_3D::saveReport()
{
    if( m_res.is_null() || m_res.contains( "error" ) )
        return;

    wxFileDialog dlg( this, _( "Save the Thermal Report" ), wxEmptyString, wxS( "thermal-report.html" ),
                      _( "HTML files (*.html)|*.html" ), wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    const json& r = m_res;
    std::string h = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Thermal report</title><style>body{font:12px "
                    "sans-serif;margin:24px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:3px 6px}</style>"
                    "</head><body><h2>3D thermal simulation</h2>";

    for( const json& t : r["summary"] )
        h += "<p>" + esc( t.get<std::string>() ).ToStdString() + "</p>";

    h += "<h3>Parts</h3><table><tr><th>Part</th><th>Package</th><th>mW</th><th>Junction °C</th><th>Case °C</th><th>Board °C</th>"
         "<th>θJA K/W</th><th>Limit °C</th></tr>";

    for( const json& p : r["parts"] )
    {
        h += "<tr><td>" + p.value( "ref", std::string() ) + "</td><td>" + p.value( "package", std::string() ) + "</td><td>"
             + Num( p["watts"].get<double>() * 1000, 0 ) + "</td><td>"
             + ( p.contains( "junction_c" ) ? Num( p["junction_c"].get<double>(), 1 ) : std::string() ) + "</td><td>"
             + num( p["case_c"] ).ToStdString() + "</td><td>" + num( p["board_c"] ).ToStdString() + "</td><td>"
             + ( p.contains( "thermal" ) ? num( p["thermal"]["theta_ja"] ).ToStdString() : std::string() ) + "</td><td>"
             + num( p["limit_c"], 0 ).ToStdString() + "</td></tr>";
    }

    h += "</table><h3>Findings</h3><ul>";

    for( const json& f : r["findings"] )
        h += "<li>" + esc( f.value( "text", std::string() ) ).ToStdString() + "</li>";

    h += "</ul><h3>Assumed</h3><ul>";

    for( const json& t : r["assumed"] )
        h += "<li>" + esc( t.get<std::string>() ).ToStdString() + "</li>";

    h += "</ul><p>Stackup: " + esc( r.value( "stackup", std::string() ) ).ToStdString() + "</p></body></html>";

    wxFFile f( dlg.GetPath(), wxS( "w" ) );

    if( f.IsOpened() )
        f.Write( wxString::FromUTF8( h ) );
}
