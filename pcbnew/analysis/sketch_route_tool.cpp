/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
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

/**
 * @file sketch_route_tool.cpp
 * Route > Sketch Route, Route > Route Bus and Place > Sketch Placement: the person draws a rough line over the
 * board (drag it freehand, or click its corners), the shared core plans what follows it (sketch_route.cpp, the same
 * C++ the web editor's engine runs) and the plan is committed as one undoable step.
 */

#include "route_plans_tool.h"
#include "analysis_overlay.h"
#include "sketch_route.h"

#include <board.h>
#include <board_commit.h>
#include <confirm.h>
#include <connectivity/connectivity_data.h>
#include <dialog_shim.h>
#include <footprint.h>
#include <lset.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_draw_panel_gal.h>
#include <pcb_edit_frame.h>
#include <pcb_track.h>
#include <ratsnest/ratsnest_data.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <tools/pcb_actions.h>
#include <tools/pcb_selection_tool.h>
#include <view/view.h>
#include <view/view_controls.h>
#include <zone.h>

#include <wx/choice.h>
#include <wx/sizer.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>
#include <wx/utils.h>

#include <set>

namespace
{
using PT = std::pair<double, double>;   // mm

wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}

wxString plural( int n, const wxString& aWord )
{
    return wxString::Format( wxT( "%d %s%s" ), n, aWord, n == 1 ? wxT( "" ) : wxT( "s" ) );
}

/// The line as drawn, and under it a band as wide as the lanes will be.
void showSketch( KIGFX::VIEW* aView, ANALYSIS_OVERLAY& aOverlay, const std::vector<PT>& aPts, const PT* aCursor,
                 double aBand )
{
    std::vector<ANALYSIS_OVERLAY::SEG> segs;
    std::vector<PT>                    pts = aPts;

    if( aCursor && !pts.empty() )
        pts.push_back( *aCursor );

    const KIGFX::COLOR4D band( 0.25, 0.75, 1.0, 0.22 ), line( 0.35, 0.85, 1.0, 0.95 );

    for( int pass = 0; pass < 2; ++pass )
    {
        if( pass == 0 && aBand <= 0 )
            continue;

        for( size_t i = 1; i < pts.size(); ++i )
            segs.push_back( { pts[i - 1].first, pts[i - 1].second, pts[i].first, pts[i].second, pass == 0 ? aBand : 0.0,
                              pass == 0 ? band : line } );
    }

    aView->Remove( &aOverlay );
    aOverlay.SetPins( {}, std::move( segs ) );

    if( !aOverlay.IsEmpty() )
        aView->Add( &aOverlay );
}

/// The nets the selection asks for (the web editor's sketchNets): a pad, a track or a via gives its net; a whole
/// footprint the nets that still have a connection to make at one of its pads, without the poured ones.
std::vector<std::string> sketchNets( PCB_EDIT_FRAME* aFrame )
{
    BOARD*                   board = aFrame->GetBoard();
    std::vector<std::string> out;
    std::set<int>            poured, seen;

    for( const ZONE* z : board->Zones() )
    {
        if( !z->GetIsRuleArea() && z->GetNetCode() > 0 )
            poured.insert( z->GetNetCode() );
    }

    auto add = [&]( int aCode )
    {
        NETINFO_ITEM* n = aCode > 0 ? board->FindNet( aCode ) : nullptr;

        if( n && seen.insert( aCode ).second )
            out.push_back( n->GetNetname().ToStdString( wxConvUTF8 ) );
    };

    std::shared_ptr<CONNECTIVITY_DATA> conn = board->GetConnectivity();

    for( EDA_ITEM* it : aFrame->GetToolManager()->GetTool<PCB_SELECTION_TOOL>()->GetSelection() )
    {
        if( const FOOTPRINT* fp = dynamic_cast<const FOOTPRINT*>( it ) )
        {
            for( const PAD* pad : fp->Pads() )
            {
                const int code = pad->GetNetCode();

                if( code <= 0 || poured.count( code ) || seen.count( code ) )
                    continue;

                RN_NET* rn = conn->GetRatsnestForNet( code );

                if( !rn )
                    continue;

                for( const CN_EDGE& e : rn->GetEdges() )
                {
                    const BOARD_CONNECTED_ITEM* a = e.GetSourceNode() ? e.GetSourceNode()->Parent() : nullptr;
                    const BOARD_CONNECTED_ITEM* b = e.GetTargetNode() ? e.GetTargetNode()->Parent() : nullptr;

                    if( ( a && a->GetParentFootprint() == fp ) || ( b && b->GetParentFootprint() == fp ) )
                    {
                        add( code );
                        break;
                    }
                }
            }
        }
        else if( it->Type() == PCB_PAD_T || it->Type() == PCB_TRACE_T || it->Type() == PCB_ARC_T
                 || it->Type() == PCB_VIA_T )
        {
            add( static_cast<const BOARD_CONNECTED_ITEM*>( it )->GetNetCode() );
        }
    }

    return out;
}

/// The planner's tracks and vias on the board, one undo step.
int commitItems( PCB_EDIT_FRAME* aFrame, const nlohmann::json& aItems, const wxString& aWhat )
{
    BOARD*       board = aFrame->GetBoard();
    BOARD_COMMIT commit( aFrame );
    auto         nm = []( double aMm ) { return KiROUND( aMm * 1e6 ); };
    int          n = 0;

    for( const nlohmann::json& it : aItems )
    {
        NETINFO_ITEM* net = board->FindNet( u8( it.value( "netName", std::string() ) ) );

        if( it.value( "kind", std::string() ) == "via" )
        {
            PCB_VIA*     via = new PCB_VIA( board );
            PCB_LAYER_ID top = F_Cu, bottom = B_Cu;

            if( it.contains( "span" ) && it["span"].is_array() && it["span"].size() == 2 )
            {
                int a = board->GetLayerID( u8( it["span"][0].get<std::string>() ) ),
                    b = board->GetLayerID( u8( it["span"][1].get<std::string>() ) );

                if( a >= 0 && b >= 0 )
                {
                    top = ToLAYER_ID( a );
                    bottom = ToLAYER_ID( b );
                }
            }

            via->SetPosition( VECTOR2I( nm( it.value( "x", 0.0 ) ), nm( it.value( "y", 0.0 ) ) ) );
            via->SetViaType( top == F_Cu && bottom == B_Cu ? VIATYPE::THROUGH : VIATYPE::BLIND );
            via->SetLayerPair( top, bottom );
            via->SetWidth( PADSTACK::ALL_LAYERS, nm( it.value( "size", 0.5 ) ) );
            via->SetDrill( nm( it.value( "drill", 0.2 ) ) );

            if( net )
                via->SetNet( net );

            commit.Add( via );
        }
        else
        {
            const int layer = board->GetLayerID( u8( it.value( "layer", std::string() ) ) );

            if( layer < 0 )
                continue;

            PCB_TRACK* track = new PCB_TRACK( board );
            track->SetStart( VECTOR2I( nm( it.value( "x1", 0.0 ) ), nm( it.value( "y1", 0.0 ) ) ) );
            track->SetEnd( VECTOR2I( nm( it.value( "x2", 0.0 ) ), nm( it.value( "y2", 0.0 ) ) ) );
            track->SetWidth( nm( it.value( "width", 0.2 ) ) );
            track->SetLayer( ToLAYER_ID( layer ) );

            if( net )
                track->SetNet( net );

            commit.Add( track );
        }

        ++n;
    }

    if( n )
        commit.Push( aWhat );

    return n;
}

/// Sketch Placement's few choices (the web dialog's, in the same order).
class DIALOG_SKETCH_PLACE : public DIALOG_SHIM
{
public:
    DIALOG_SKETCH_PLACE( wxWindow* aParent, int aCount ) :
            DIALOG_SHIM( aParent, wxID_ANY, _( "Sketch Placement" ), wxDefaultPosition, wxDefaultSize,
                         wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER )
    {
        wxBoxSizer* top = new wxBoxSizer( wxVERTICAL );
        wxStaticText* note = new wxStaticText( this, wxID_ANY,
                wxString::Format( _( "%s selected. After OK, draw a line to spread them along it, or a closed "
                                     "loop to pack them inside it." ), plural( aCount, _( "footprint" ) ) ) );
        note->Wrap( 420 );
        top->Add( note, 0, wxALL, 10 );

        wxFlexGridSizer* grid = new wxFlexGridSizer( 2, 6, 10 );
        grid->AddGrowableCol( 1, 1 );

        auto row = [&]( const wxString& aLabel, wxWindow* aCtrl )
        {
            grid->Add( new wxStaticText( this, wxID_ANY, aLabel ), 0, wxALIGN_CENTER_VERTICAL );
            grid->Add( aCtrl, 1, wxEXPAND );
        };

        m_spacing = new wxTextCtrl( this, wxID_ANY, wxT( "0.5" ) );
        row( _( "Spacing between courtyards (mm):" ), m_spacing );

        m_rotate = new wxChoice( this, wxID_ANY );
        m_rotate->Append( _( "Keep each part's rotation" ) );
        m_rotate->Append( _( "Turn parts along the line" ) );
        m_rotate->Append( _( "Turn parts across the line" ) );
        m_rotate->SetSelection( 0 );
        row( _( "Rotation:" ), m_rotate );

        m_step = new wxChoice( this, wxID_ANY );
        m_step->Append( wxT( "45°" ) );
        m_step->Append( wxT( "90°" ) );
        m_step->Append( _( "Free" ) );
        m_step->SetSelection( 0 );
        row( _( "Rotation step:" ), m_step );

        m_order = new wxChoice( this, wxID_ANY );
        m_order->Append( _( "As they lie along the line" ) );
        m_order->Append( _( "By reference" ) );
        m_order->Append( _( "By net, connected parts together" ) );
        m_order->SetSelection( 0 );
        row( _( "Order:" ), m_order );

        top->Add( grid, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10 );
        top->Add( CreateStdDialogButtonSizer( wxOK | wxCANCEL ), 0, wxEXPAND | wxALL, 8 );
        SetSizerAndFit( top );
        SetupStandardButtons();
        finishDialogSettings();
    }

    nlohmann::json Options() const
    {
        static const char* rot[] = { "keep", "along", "across" };
        static const char* ord[] = { "path", "ref", "net" };
        static const double step[] = { 45, 90, 0 };
        double spacing = 0.5;

        m_spacing->GetValue().ToCDouble( &spacing );

        return { { "spacing", std::max( 0.0, spacing ) },
                 { "rotate", rot[std::max( 0, m_rotate->GetSelection() )] },
                 { "angle_step", step[std::max( 0, m_step->GetSelection() )] },
                 { "order", ord[std::max( 0, m_order->GetSelection() )] } };
    }

private:
    wxTextCtrl* m_spacing;
    wxChoice*   m_rotate;
    wxChoice*   m_step;
    wxChoice*   m_order;
};
}   // namespace


bool ROUTE_PLANS_TOOL::sketch( const TOOL_EVENT& aEvent, const wxString& aPrompt, double aBand, bool aCanClose,
                               std::vector<std::pair<double, double>>& aPts, bool& aClosed )
{
    PCB_EDIT_FRAME*        frame = getEditFrame<PCB_EDIT_FRAME>();
    KIGFX::VIEW*           view = getView();
    KIGFX::VIEW_CONTROLS*  controls = getViewControls();
    ANALYSIS_OVERLAY       overlay;
    bool                   freehand = false, done = false;
    auto                   mm = []( const VECTOR2D& p ) { return PT( p.x / 1e6, p.y / 1e6 ); };

    aPts.clear();
    aClosed = false;

    frame->PushTool( aEvent );
    Activate();
    frame->DisplayToolMsg( aPrompt );
    controls->ShowCursor( true );
    controls->SetAutoPan( true );

    auto setCursor = [&]() { frame->GetCanvas()->SetCurrentCursor( KICURSOR::PENCIL ); };
    setCursor();

    while( TOOL_EVENT* evt = Wait() )
    {
        setCursor();

        const PT     at = mm( controls->GetMousePosition() );
        const double px = view->ToWorld( VECTOR2D( 1, 0 ), false ).x / 1e6;   // mm per pixel

        if( evt->IsCancelInteractive() || evt->IsActivate() )
        {
            aPts.clear();
            break;
        }
        else if( evt->IsDrag( BUT_LEFT ) )
        {
            // a drag draws freehand, a point every few pixels, and ends the line where the button comes up
            if( !freehand )
            {
                freehand = true;

                if( aPts.empty() )
                    aPts.push_back( mm( evt->DragOrigin() ) );
            }

            if( std::hypot( at.first - aPts.back().first, at.second - aPts.back().second ) >= 4 * px )
                aPts.push_back( at );

            showSketch( view, overlay, aPts, nullptr, aBand );
        }
        else if( evt->IsMouseUp( BUT_LEFT ) && freehand )
        {
            if( at != aPts.back() )
                aPts.push_back( at );

            done = true;
        }
        else if( evt->IsDblClick( BUT_LEFT ) || evt->IsAction( &ACTIONS::finishInteractive )
                 || ( evt->IsKeyPressed() && ( evt->KeyCode() == WXK_RETURN || evt->KeyCode() == WXK_NUMPAD_ENTER ) ) )
        {
            if( evt->IsDblClick( BUT_LEFT ) && ( aPts.empty() || at != aPts.back() ) )
                aPts.push_back( at );

            done = true;
        }
        else if( evt->IsClick( BUT_LEFT ) )
        {
            if( aPts.empty() || at != aPts.back() )
                aPts.push_back( at );

            showSketch( view, overlay, aPts, &at, aBand );
        }
        else if( evt->IsAction( &ACTIONS::deleteLastPoint ) || evt->IsAction( &ACTIONS::doDelete )
                 || ( evt->IsKeyPressed() && evt->KeyCode() == WXK_BACK ) )
        {
            if( !aPts.empty() )
                aPts.pop_back();

            showSketch( view, overlay, aPts, &at, aBand );
        }
        else if( evt->IsMotion() )
        {
            showSketch( view, overlay, aPts, &at, aBand );
        }
        else
        {
            evt->SetPassEvent();
        }

        if( done )
            break;
    }

    view->Remove( &overlay );
    controls->SetAutoPan( false );
    controls->ShowCursor( false );
    frame->DisplayToolMsg( wxEmptyString );
    frame->GetCanvas()->SetCurrentCursor( KICURSOR::ARROW );
    frame->PopTool( aEvent );
    frame->GetCanvas()->Refresh();

    if( !done || aPts.size() < 2 )
    {
        aPts.clear();
        return false;
    }

    // a line that ends near its start is a closed loop (the web editor's rule)
    double len = 0;

    for( size_t i = 1; i < aPts.size(); ++i )
        len += std::hypot( aPts[i].first - aPts[i - 1].first, aPts[i].second - aPts[i - 1].second );

    aClosed = aCanClose && aPts.size() >= 4
              && std::hypot( aPts.front().first - aPts.back().first, aPts.front().second - aPts.back().second )
                         < std::max( 1.0, 0.08 * len );
    return true;
}


int ROUTE_PLANS_TOOL::sketchRoute( const TOOL_EVENT& aEvent, bool aBus )
{
    PCB_EDIT_FRAME* frame = getEditFrame<PCB_EDIT_FRAME>();
    BOARD*          board = frame->GetBoard();
    const wxString  what = aBus ? _( "Route Bus" ) : _( "Sketch Route" );

    std::vector<std::string> nets = sketchNets( frame );

    if( aBus && nets.size() < 2 )
    {
        frame->ShowInfoBarMsg( _( "Route Bus: select the pads, tracks or footprints of two or more nets first" ) );
        return 0;
    }

    nlohmann::json request = { { "kind", "sketch_route" }, { "mode", "auto" } };
    const PCB_LAYER_ID active = frame->GetActiveLayer();

    if( IsCopperLayer( active ) )
        request["layer"] = LSET::Name( active ).ToStdString( wxConvUTF8 );

    if( !nets.empty() )
        request["nets"] = nets;

    // the band under the line is as wide as the lanes will be
    double band = 0;

    if( !nets.empty() )
    {
        nlohmann::json info = request;
        info["info"] = true;
        nlohmann::json a = ANALYSIS::SketchRouteJson( board, info );

        if( a.contains( "bus" ) && a["bus"].is_object() )
            band = a["bus"].value( "width", 0.0 );
    }

    wxString prompt;

    if( nets.size() == 1 )
        prompt = wxString::Format( _( "Draw the way for %s: drag a line, or click its corners and double-click the last" ),
                                   u8( nets[0] ) );
    else if( !nets.empty() )
        prompt = wxString::Format( _( "Draw the way for %s: drag a line, or click its corners and double-click the last" ),
                                   plural( (int) nets.size(), _( "net" ) ) );
    else
        prompt = _( "Draw from the pads to route to where they connect: drag a line, or click its corners and double-click the last" );

    std::vector<PT> pts;
    bool            closed = false;

    if( !sketch( aEvent, prompt, band, false, pts, closed ) )
        return 0;

    request["path"] = nlohmann::json::array();

    for( const PT& p : pts )
        request["path"].push_back( { p.first, p.second } );

    nlohmann::json res;

    {
        wxBusyCursor busy;
        res = ANALYSIS::SketchRouteJson( board, request );
    }

    const nlohmann::json items = res.value( "items", nlohmann::json::array() );

    if( res.contains( "error" ) && items.empty() )
    {
        frame->ShowInfoBarError( what + wxT( ": " ) + u8( res["error"].get<std::string>() ) );
        return 0;
    }

    commitItems( frame, items, what );

    const int total = res.value( "total", 0 ), routed = res.value( "routed", 0 );
    wxString  text = wxString::Format( _( "%s: %d of %s routed, %s, %s" ), what, routed, plural( total, _( "net" ) ),
                                       plural( res.value( "segments", 0 ), _( "track" ) ),
                                       plural( res.value( "vias", 0 ), _( "via" ) ) );
    frame->SetStatusText( text );

    const nlohmann::json failed = res.value( "failed", nlohmann::json::array() );

    if( !failed.empty() )
    {
        wxString list;

        for( const nlohmann::json& f : failed )
            list += u8( f.value( "net", std::string() ) ) + wxT( ": " ) + u8( f.value( "reason", std::string() ) )
                    + wxT( "\n" );

        if( items.empty() )
            frame->ShowInfoBarWarning( text + wxT( ". " ) + list.BeforeFirst( '\n' ) );
        else
            DisplayInfoMessage( frame, wxString::Format( _( "%d of %s routed. Undo takes the whole run back. "
                                                           "These are still open:" ), routed,
                                                         plural( total, _( "net" ) ) ), list );
    }

    return 0;
}


int ROUTE_PLANS_TOOL::SketchRoute( const TOOL_EVENT& aEvent )
{
    return sketchRoute( aEvent, false );
}


int ROUTE_PLANS_TOOL::RouteBus( const TOOL_EVENT& aEvent )
{
    return sketchRoute( aEvent, true );
}


int ROUTE_PLANS_TOOL::SketchPlace( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*          frame = getEditFrame<PCB_EDIT_FRAME>();
    BOARD*                   board = frame->GetBoard();
    std::vector<std::string> refs;

    for( EDA_ITEM* it : m_toolMgr->GetTool<PCB_SELECTION_TOOL>()->GetSelection() )
    {
        if( const FOOTPRINT* fp = dynamic_cast<const FOOTPRINT*>( it ) )
            refs.push_back( fp->GetReference().ToStdString( wxConvUTF8 ) );
    }

    if( refs.empty() )
    {
        frame->ShowInfoBarMsg( _( "Sketch Placement: select the footprints to place first" ) );
        return 0;
    }

    DIALOG_SKETCH_PLACE dlg( frame, (int) refs.size() );

    if( dlg.ShowModal() != wxID_OK )
        return 0;

    std::vector<PT> pts;
    bool            closed = false;

    if( !sketch( aEvent, wxString::Format( _( "Draw a line to spread %s along it, or a closed loop to pack them inside" ),
                                           plural( (int) refs.size(), _( "footprint" ) ) ),
                 0, true, pts, closed ) )
        return 0;

    nlohmann::json request = dlg.Options();
    request["kind"] = "sketch_place";
    request["footprints"] = refs;
    request["closed"] = closed;
    request["path"] = nlohmann::json::array();

    for( const PT& p : pts )
        request["path"].push_back( { p.first, p.second } );

    nlohmann::json res;

    {
        wxBusyCursor busy;
        res = ANALYSIS::SketchPlaceJson( board, request );
    }

    const nlohmann::json placed = res.value( "placements", nlohmann::json::array() );

    if( res.contains( "error" ) && placed.empty() )
    {
        frame->ShowInfoBarError( _( "Sketch Placement: " ) + u8( res["error"].get<std::string>() ) );
        return 0;
    }

    BOARD_COMMIT commit( frame );
    int          n = 0;

    for( const nlohmann::json& p : placed )
    {
        FOOTPRINT* fp = board->FindFootprintByReference( u8( p.value( "ref", std::string() ) ) );

        if( !fp )
            continue;

        commit.Modify( fp );
        fp->SetOrientationDegrees( p.value( "rot", fp->GetOrientationDegrees() ) );
        fp->SetPosition( VECTOR2I( KiROUND( p.value( "x", 0.0 ) * 1e6 ), KiROUND( p.value( "y", 0.0 ) * 1e6 ) ) );
        ++n;
    }

    if( n )
        commit.Push( _( "Sketch Placement" ) );

    const int left = (int) res.value( "unplaced", nlohmann::json::array() ).size();
    wxString  text = wxString::Format( _( "Sketch Placement: %s placed %s" ), plural( n, _( "footprint" ) ),
                                       res.value( "mode", std::string() ) == "area" ? _( "inside the loop" )
                                                                                    : _( "along the line" ) );

    if( left )
        frame->ShowInfoBarWarning( text + wxString::Format( _( "; %d did not fit and stayed where they were" ), left ) );

    frame->SetStatusText( text );
    return 0;
}


// ====================================================================================================================
// ActiveRoute (pick connections, they are routed at once) and Route Multiple Tracks (a group of tracks that follows
// the cursor).  Both plan in the shared core: active_route.cpp and sketch_route.cpp's open ended lanes.
// ====================================================================================================================

#include "active_route.h"

#include <settings/color_settings.h>
#include <wx/checkbox.h>
#include <wx/checklst.h>

namespace
{
/// What Route > ActiveRoute Settings... holds, for the session (the web editor keeps the same three).
struct ACTIVE_ROUTE_SETTINGS
{
    std::set<std::string> layersOff;     ///< copper layers ActiveRoute may not use
    bool                  vias = false;
    double                gap = 0;       ///< mm between neighbouring tracks of a group; 0: the nets' clearance
};

ACTIVE_ROUTE_SETTINGS g_activeRoute;

std::string layerName( PCB_LAYER_ID aLayer )
{
    return LSET::Name( aLayer ).ToStdString( wxConvUTF8 );
}

/// The layers ActiveRoute may use: the active one first, then the rest of the stack, without those switched off.
std::vector<std::string> allowedLayers( PCB_EDIT_FRAME* aFrame )
{
    std::vector<std::string> out;
    const PCB_LAYER_ID       active = aFrame->GetActiveLayer();

    if( IsCopperLayer( active ) && !g_activeRoute.layersOff.count( layerName( active ) ) )
        out.push_back( layerName( active ) );

    for( PCB_LAYER_ID l : LSET( aFrame->GetBoard()->GetEnabledLayers() & LSET::AllCuMask() ).CuStack() )
    {
        const std::string n = layerName( l );

        if( !g_activeRoute.layersOff.count( n ) && std::find( out.begin(), out.end(), n ) == out.end() )
            out.push_back( n );
    }

    return out;
}

/// What the selection picks for ActiveRoute; false when nothing that carries a connection is selected.
bool selectionPicks( PCB_EDIT_FRAME* aFrame, nlohmann::json& aRequest )
{
    nlohmann::json refs = nlohmann::json::array(), pads = nlohmann::json::array(), at = nlohmann::json::array();
    auto           mm = []( const VECTOR2I& p ) { return nlohmann::json::array( { p.x / 1e6, p.y / 1e6 } ); };

    for( EDA_ITEM* it : aFrame->GetToolManager()->GetTool<PCB_SELECTION_TOOL>()->GetSelection() )
    {
        if( const FOOTPRINT* fp = dynamic_cast<const FOOTPRINT*>( it ) )
        {
            refs.push_back( fp->GetReference().ToStdString( wxConvUTF8 ) );
        }
        else if( it->Type() == PCB_PAD_T )
        {
            const PAD* pad = static_cast<const PAD*>( it );

            if( const FOOTPRINT* fp = pad->GetParentFootprint() )
                pads.push_back( { fp->GetReference().ToStdString( wxConvUTF8 ), pad->GetNumber().ToStdString( wxConvUTF8 ) } );
        }
        else if( it->Type() == PCB_TRACE_T || it->Type() == PCB_ARC_T )
        {
            const PCB_TRACK* t = static_cast<const PCB_TRACK*>( it );
            at.push_back( mm( t->GetStart() ) );
            at.push_back( mm( t->GetEnd() ) );
        }
        else if( it->Type() == PCB_VIA_T )
        {
            at.push_back( mm( static_cast<const PCB_VIA*>( it )->GetPosition() ) );
        }
    }

    if( refs.empty() && pads.empty() && at.empty() )
        return false;

    if( !refs.empty() )
        aRequest["refs"] = refs;

    if( !pads.empty() )
        aRequest["pads"] = pads;

    if( !at.empty() )
        aRequest["at"] = at;

    return true;
}

double distToSeg( const PT& p, const PT& a, const PT& b )
{
    const double dx = b.first - a.first, dy = b.second - a.second, l2 = dx * dx + dy * dy;
    double       t = l2 > 0 ? ( ( p.first - a.first ) * dx + ( p.second - a.second ) * dy ) / l2 : 0;
    t = std::clamp( t, 0.0, 1.0 );
    return std::hypot( p.first - ( a.first + t * dx ), p.second - ( a.second + t * dy ) );
}

bool strokesCross( const PT& a, const PT& b, const PT& c, const PT& d )
{
    auto side = []( const PT& p, const PT& q, const PT& r )
    {
        return ( q.first - p.first ) * ( r.second - p.second ) - ( q.second - p.second ) * ( r.first - p.first );
    };

    const double d1 = side( c, d, a ), d2 = side( c, d, b ), d3 = side( a, b, c ), d4 = side( a, b, d );
    return ( ( d1 > 0 && d2 < 0 ) || ( d1 < 0 && d2 > 0 ) ) && ( ( d3 > 0 && d4 < 0 ) || ( d3 < 0 && d4 > 0 ) );
}

PT ptOf( const nlohmann::json& j )
{
    return j.is_array() && j.size() >= 2 ? PT( j[0].get<double>(), j[1].get<double>() ) : PT( 0, 0 );
}

/// Route > ActiveRoute Settings...
class DIALOG_ACTIVE_ROUTE_SETTINGS : public DIALOG_SHIM
{
public:
    DIALOG_ACTIVE_ROUTE_SETTINGS( PCB_EDIT_FRAME* aParent ) :
            DIALOG_SHIM( aParent, wxID_ANY, _( "ActiveRoute Settings" ), wxDefaultPosition, wxDefaultSize,
                         wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER )
    {
        wxBoxSizer*   top = new wxBoxSizer( wxVERTICAL );
        wxStaticText* note = new wxStaticText( this, wxID_ANY,
                _( "ActiveRoute lays the picked connections on these layers. A group is tried first on the layer "
                   "its pads are on; the active layer wins a tie." ) );
        note->Wrap( 380 );
        top->Add( note, 0, wxALL, 10 );

        m_layers = new wxCheckListBox( this, wxID_ANY );

        for( PCB_LAYER_ID l : LSET( aParent->GetBoard()->GetEnabledLayers() & LSET::AllCuMask() ).CuStack() )
        {
            m_names.push_back( layerName( l ) );
            const int row = m_layers->Append( aParent->GetBoard()->GetLayerName( l ) );
            m_layers->Check( row, !g_activeRoute.layersOff.count( m_names.back() ) );
        }

        top->Add( m_layers, 1, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10 );

        m_vias = new wxCheckBox( this, wxID_ANY, _( "Allow vias (off: a connection that cannot stay on one layer is left open)" ) );
        m_vias->SetValue( g_activeRoute.vias );
        top->Add( m_vias, 0, wxLEFT | wxRIGHT | wxBOTTOM, 10 );

        wxBoxSizer* row = new wxBoxSizer( wxHORIZONTAL );
        row->Add( new wxStaticText( this, wxID_ANY, _( "Gap between tracks of a group (mm, 0 = the clearance):" ) ), 0,
                  wxALIGN_CENTER_VERTICAL | wxRIGHT, 8 );
        m_gap = new wxTextCtrl( this, wxID_ANY, wxString::FromCDouble( g_activeRoute.gap, 3 ) );
        row->Add( m_gap, 0 );
        top->Add( row, 0, wxLEFT | wxRIGHT | wxBOTTOM, 10 );

        top->Add( CreateStdDialogButtonSizer( wxOK | wxCANCEL ), 0, wxEXPAND | wxALL, 8 );
        SetSizerAndFit( top );
        SetupStandardButtons();
        finishDialogSettings();
    }

    bool TransferDataFromWindow() override
    {
        std::set<std::string> off;

        for( size_t i = 0; i < m_names.size(); ++i )
        {
            if( !m_layers->IsChecked( (unsigned) i ) )
                off.insert( m_names[i] );
        }

        if( off.size() == m_names.size() )
        {
            DisplayError( this, _( "ActiveRoute needs at least one layer." ) );
            return false;
        }

        double gap = 0;
        m_gap->GetValue().ToCDouble( &gap );
        g_activeRoute.layersOff = off;
        g_activeRoute.vias = m_vias->GetValue();
        g_activeRoute.gap = std::clamp( gap, 0.0, 10.0 );
        return true;
    }

private:
    wxCheckListBox*          m_layers;
    wxCheckBox*              m_vias;
    wxTextCtrl*              m_gap;
    std::vector<std::string> m_names;
};

/// The planner's tracks as a preview, each in its layer's colour.
void showPlanned( PCB_EDIT_FRAME* aFrame, KIGFX::VIEW* aView, ANALYSIS_OVERLAY& aOverlay, const nlohmann::json& aItems,
                  const std::vector<PT>& aPath )
{
    std::vector<ANALYSIS_OVERLAY::SEG> segs;
    std::vector<ANALYSIS_OVERLAY::PIN> pins;
    BOARD*                             board = aFrame->GetBoard();

    for( const nlohmann::json& it : aItems )
    {
        if( it.value( "kind", std::string() ) == "via" )
        {
            pins.push_back( { it.value( "x", 0.0 ), it.value( "y", 0.0 ), it.value( "size", 0.5 ) / 2, 0.08,
                              KIGFX::COLOR4D( 0.9, 0.9, 0.9, 0.9 ), false } );
            continue;
        }

        const int      id = board->GetLayerID( u8( it.value( "layer", std::string() ) ) );
        KIGFX::COLOR4D c = id >= 0 ? aFrame->GetColorSettings()->GetColor( id ) : KIGFX::COLOR4D( 0.8, 0.2, 0.2, 1 );
        c.a = 0.8;
        segs.push_back( { it.value( "x1", 0.0 ), it.value( "y1", 0.0 ), it.value( "x2", 0.0 ), it.value( "y2", 0.0 ),
                          it.value( "width", 0.2 ), c } );
    }

    for( size_t i = 1; i < aPath.size(); ++i )
        segs.push_back( { aPath[i - 1].first, aPath[i - 1].second, aPath[i].first, aPath[i].second, 0.0,
                          KIGFX::COLOR4D( 0.35, 0.85, 1.0, 0.6 ) } );

    aView->Remove( &aOverlay );
    aOverlay.SetPins( std::move( pins ), std::move( segs ) );

    if( !aOverlay.IsEmpty() )
        aView->Add( &aOverlay );
}
}   // namespace


int ROUTE_PLANS_TOOL::ActiveRouteSettings( const TOOL_EVENT& aEvent )
{
    DIALOG_ACTIVE_ROUTE_SETTINGS dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


bool ROUTE_PLANS_TOOL::pickConnections( const TOOL_EVENT& aEvent, const nlohmann::json& aAll, nlohmann::json& aPicked )
{
    PCB_EDIT_FRAME*       frame = getEditFrame<PCB_EDIT_FRAME>();
    KIGFX::VIEW*          view = getView();
    KIGFX::VIEW_CONTROLS* controls = getViewControls();
    ANALYSIS_OVERLAY      overlay;
    std::vector<bool>     on( aAll.size(), false );
    std::vector<int>      order;
    bool                  done = false, dragging = false;
    PT                    dragFrom, dragTo;
    int                   hover = -1;
    auto                  mm = []( const VECTOR2D& p ) { return PT( p.x / 1e6, p.y / 1e6 ); };

    aPicked = nlohmann::json::array();
    frame->PushTool( aEvent );
    Activate();
    controls->ShowCursor( true );
    controls->SetAutoPan( true );

    auto show = [&]( double aPx )
    {
        std::vector<ANALYSIS_OVERLAY::SEG> segs;
        int                                n = 0;

        for( size_t i = 0; i < aAll.size(); ++i )
        {
            const PT a = ptOf( aAll[i]["from"] ), b = ptOf( aAll[i]["to"] );

            if( on[i] )
            {
                segs.push_back( { a.first, a.second, b.first, b.second, 3 * aPx, KIGFX::COLOR4D( 0.25, 0.85, 1.0, 0.95 ) } );
                ++n;
            }
            else if( (int) i == hover )
            {
                segs.push_back( { a.first, a.second, b.first, b.second, 3 * aPx, KIGFX::COLOR4D( 1.0, 1.0, 1.0, 0.6 ) } );
            }
        }

        if( dragging )
            segs.push_back( { dragFrom.first, dragFrom.second, dragTo.first, dragTo.second, 0.0, KIGFX::COLOR4D( 1.0, 0.8, 0.2, 0.95 ) } );

        view->Remove( &overlay );
        overlay.SetPins( {}, std::move( segs ) );

        if( !overlay.IsEmpty() )
            view->Add( &overlay );

        frame->DisplayToolMsg( wxString::Format( _( "ActiveRoute: click the connections to route, or drag a line across "
                                                    "them (%d picked). Double-click or Enter routes them, Esc cancels" ), n ) );
        frame->GetCanvas()->Refresh();
    };

    show( view->ToWorld( VECTOR2D( 1, 0 ), false ).x / 1e6 );

    while( TOOL_EVENT* evt = Wait() )
    {
        frame->GetCanvas()->SetCurrentCursor( KICURSOR::BULLSEYE );

        const PT     at = mm( controls->GetMousePosition() );
        const double px = view->ToWorld( VECTOR2D( 1, 0 ), false ).x / 1e6;

        auto nearest = [&]() -> int
        {
            int    best = -1;
            double bestD = 8 * px;

            for( size_t i = 0; i < aAll.size(); ++i )
            {
                const double d = distToSeg( at, ptOf( aAll[i]["from"] ), ptOf( aAll[i]["to"] ) );

                if( d < bestD )
                {
                    bestD = d;
                    best = (int) i;
                }
            }

            return best;
        };

        if( evt->IsCancelInteractive() || evt->IsActivate() )
        {
            std::fill( on.begin(), on.end(), false );
            break;
        }
        else if( evt->IsDrag( BUT_LEFT ) )
        {
            if( !dragging )
            {
                dragging = true;
                dragFrom = mm( evt->DragOrigin() );
            }

            dragTo = at;
            show( px );
        }
        else if( evt->IsMouseUp( BUT_LEFT ) && dragging )
        {
            dragging = false;

            for( size_t i = 0; i < aAll.size(); ++i )
            {
                if( !on[i] && strokesCross( dragFrom, at, ptOf( aAll[i]["from"] ), ptOf( aAll[i]["to"] ) ) )
                {
                    on[i] = true;
                    order.push_back( (int) i );
                }
            }

            show( px );
        }
        else if( evt->IsDblClick( BUT_LEFT ) || evt->IsAction( &ACTIONS::finishInteractive )
                 || ( evt->IsKeyPressed() && ( evt->KeyCode() == WXK_RETURN || evt->KeyCode() == WXK_NUMPAD_ENTER ) ) )
        {
            // (the first click of a double-click has already toggled what lies under it: put it back on)
            const int h = nearest();

            if( evt->IsDblClick( BUT_LEFT ) && h >= 0 && !on[h] )
            {
                on[h] = true;
                order.push_back( h );
            }

            done = true;
        }
        else if( evt->IsClick( BUT_LEFT ) )
        {
            const int h = nearest();

            if( h >= 0 )
            {
                on[h] = !on[h];

                if( on[h] )
                    order.push_back( h );
            }

            show( px );
        }
        else if( evt->IsAction( &ACTIONS::deleteLastPoint ) || evt->IsAction( &ACTIONS::doDelete )
                 || ( evt->IsKeyPressed() && evt->KeyCode() == WXK_BACK ) )
        {
            while( !order.empty() )
            {
                const int last = order.back();
                order.pop_back();

                if( on[last] )
                {
                    on[last] = false;
                    break;
                }
            }

            show( px );
        }
        else if( evt->IsMotion() )
        {
            const int h = nearest();

            if( h != hover )
            {
                hover = h;
                show( px );
            }
        }
        else
        {
            evt->SetPassEvent();
        }

        if( done )
            break;
    }

    view->Remove( &overlay );
    controls->SetAutoPan( false );
    controls->ShowCursor( false );
    frame->DisplayToolMsg( wxEmptyString );
    frame->GetCanvas()->SetCurrentCursor( KICURSOR::ARROW );
    frame->PopTool( aEvent );
    frame->GetCanvas()->Refresh();

    for( size_t i = 0; i < aAll.size(); ++i )
    {
        if( on[i] )
            aPicked.push_back( { { "net", aAll[i].value( "net", std::string() ) }, { "from", aAll[i]["from"] }, { "to", aAll[i]["to"] } } );
    }

    return done && !aPicked.empty();
}


int ROUTE_PLANS_TOOL::activeRoute( const TOOL_EVENT& aEvent, bool aGuide )
{
    PCB_EDIT_FRAME* frame = getEditFrame<PCB_EDIT_FRAME>();
    BOARD*          board = frame->GetBoard();
    const wxString  what = _( "ActiveRoute" );

    nlohmann::json request = { { "kind", "active_route" }, { "layers", allowedLayers( frame ) }, { "vias", g_activeRoute.vias } };

    if( g_activeRoute.gap > 0 )
        request["gap"] = g_activeRoute.gap;

    if( request["layers"].empty() )
    {
        frame->ShowInfoBarError( _( "ActiveRoute: every copper layer is switched off in ActiveRoute Settings" ) );
        return 0;
    }

    nlohmann::json info = request;
    info["info"] = true;

    if( selectionPicks( frame, request ) )
    {
        // the selection names the connections: they are routed at once
        nlohmann::json probe = request;
        probe["info"] = true;
        const nlohmann::json a = ANALYSIS::ActiveRouteJson( board, probe );

        if( a.value( "connections", nlohmann::json::array() ).empty() )
        {
            frame->ShowInfoBarMsg( _( "ActiveRoute: nothing selected has a connection left to route" ) );
            return 0;
        }
    }
    else
    {
        const nlohmann::json a = ANALYSIS::ActiveRouteJson( board, info );
        const nlohmann::json all = a.value( "connections", nlohmann::json::array() );

        if( all.empty() )
        {
            frame->ShowInfoBarMsg( _( "ActiveRoute: every connection of the board is already routed" ) );
            return 0;
        }

        nlohmann::json picked;

        if( !pickConnections( aEvent, all, picked ) )
            return 0;

        request["connections"] = picked;
    }

    if( aGuide )
    {
        std::vector<PT> pts;
        bool            closed = false;

        if( !sketch( aEvent, _( "Draw the guide the connections follow: drag a line, or click its corners and double-click the last" ),
                     0, false, pts, closed ) )
            return 0;

        request["guide"] = nlohmann::json::array();

        for( const PT& p : pts )
            request["guide"].push_back( { p.first, p.second } );
    }

    nlohmann::json res;

    {
        wxBusyCursor busy;
        res = ANALYSIS::ActiveRouteJson( board, request );
    }

    const nlohmann::json items = res.value( "items", nlohmann::json::array() );

    if( res.contains( "error" ) && items.empty() )
    {
        frame->ShowInfoBarError( what + wxT( ": " ) + u8( res["error"].get<std::string>() ) );
        return 0;
    }

    commitItems( frame, items, what );

    const int total = res.value( "total", 0 ), routed = res.value( "routed", 0 );
    wxString  text = wxString::Format( _( "%s: %d of %s routed in %s, %s, %s" ), what, routed, plural( total, _( "connection" ) ),
                                       plural( (int) res.value( "groups", nlohmann::json::array() ).size(), _( "group" ) ),
                                       plural( res.value( "segments", 0 ), _( "track" ) ),
                                       plural( res.value( "vias", 0 ), _( "via" ) ) );
    frame->SetStatusText( text );

    const nlohmann::json failed = res.value( "failed", nlohmann::json::array() );

    if( !failed.empty() )
    {
        wxString list;

        for( const nlohmann::json& f : failed )
            list += u8( f.value( "net", std::string() ) ) + wxT( ": " ) + u8( f.value( "reason", std::string() ) ) + wxT( "\n" );

        if( items.empty() )
            frame->ShowInfoBarWarning( text + wxT( ". " ) + list.BeforeFirst( '\n' ) );
        else
            DisplayInfoMessage( frame, wxString::Format( _( "%d of %s routed. Undo takes the whole run back. These are still open:" ),
                                                         routed, plural( total, _( "connection" ) ) ), list );
    }

    return 0;
}


int ROUTE_PLANS_TOOL::ActiveRoute( const TOOL_EVENT& aEvent )
{
    return activeRoute( aEvent, false );
}


int ROUTE_PLANS_TOOL::ActiveRouteGuide( const TOOL_EVENT& aEvent )
{
    return activeRoute( aEvent, true );
}


int ROUTE_PLANS_TOOL::RouteMultiple( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*       frame = getEditFrame<PCB_EDIT_FRAME>();
    BOARD*                board = frame->GetBoard();
    KIGFX::VIEW*          view = getView();
    KIGFX::VIEW_CONTROLS* controls = getViewControls();
    const wxString        what = _( "Route Multiple Tracks" );

    const std::vector<std::string> nets = sketchNets( frame );

    if( nets.empty() )
    {
        frame->ShowInfoBarMsg( _( "Route Multiple Tracks: select the pads or the track ends to start from first" ) );
        return 0;
    }

    // where each net may start: the selected pads, the ends of the selected tracks
    nlohmann::json from = nlohmann::json::object();
    auto           mmOf = []( const VECTOR2I& p ) { return nlohmann::json::array( { p.x / 1e6, p.y / 1e6 } ); };

    auto start = [&]( const BOARD_CONNECTED_ITEM* aItem, const VECTOR2I& aAt )
    {
        if( aItem->GetNetCode() <= 0 )
            return;

        const std::string net = aItem->GetNetname().ToStdString( wxConvUTF8 );

        if( std::find( nets.begin(), nets.end(), net ) != nets.end() )
            from[net].push_back( mmOf( aAt ) );
    };

    for( EDA_ITEM* it : m_toolMgr->GetTool<PCB_SELECTION_TOOL>()->GetSelection() )
    {
        if( const FOOTPRINT* fp = dynamic_cast<const FOOTPRINT*>( it ) )
        {
            for( const PAD* pad : fp->Pads() )
                start( pad, pad->GetPosition() );
        }
        else if( it->Type() == PCB_PAD_T )
        {
            start( static_cast<const PAD*>( it ), static_cast<const PAD*>( it )->GetPosition() );
        }
        else if( it->Type() == PCB_TRACE_T || it->Type() == PCB_ARC_T )
        {
            const PCB_TRACK* t = static_cast<const PCB_TRACK*>( it );
            start( t, t->GetStart() );
            start( t, t->GetEnd() );
        }
        else if( it->Type() == PCB_VIA_T )
        {
            start( static_cast<const PCB_VIA*>( it ), static_cast<const PCB_VIA*>( it )->GetPosition() );
        }
    }

    nlohmann::json base = { { "kind", "sketch_route" }, { "mode", "auto" }, { "nets", nets }, { "from", from } };
    const PCB_LAYER_ID active = frame->GetActiveLayer();

    if( IsCopperLayer( active ) )
        base["layer"] = layerName( active );

    double           gap = g_activeRoute.gap;
    std::vector<PT>  corners;
    ANALYSIS_OVERLAY overlay;
    nlohmann::json   last;
    bool             done = false;
    auto             mm = []( const VECTOR2D& p ) { return PT( p.x / 1e6, p.y / 1e6 ); };

    auto plan = [&]( const PT& aCursor, bool aFinal ) -> nlohmann::json
    {
        nlohmann::json r = base;
        r["path"] = nlohmann::json::array();

        for( const PT& p : corners )
            r["path"].push_back( { p.first, p.second } );

        if( corners.empty() || aCursor != corners.back() )
            r["path"].push_back( { aCursor.first, aCursor.second } );

        if( gap > 0 )
            r["gap"] = gap;

        if( aFinal )
        {
            // at the end the group joins the pads it has arrived at, or stops where it is
            r["open_end"] = "auto";
            r["stitch"] = false;
            r["vias"] = g_activeRoute.vias;
            r["layers"] = g_activeRoute.vias ? nlohmann::json( allowedLayers( frame ) )
                                             : nlohmann::json::array( { base.value( "layer", std::string( "F.Cu" ) ) } );
        }
        else
        {
            r["open_end"] = true;
            r["finish"] = false;
        }

        return ANALYSIS::SketchRouteJson( board, r );
    };

    auto show = [&]( const PT& aCursor )
    {
        last = plan( aCursor, false );
        std::vector<PT> line = corners;
        line.push_back( aCursor );
        showPlanned( frame, view, overlay, last.value( "items", nlohmann::json::array() ), line );

        const nlohmann::json bus = last.value( "bus", nlohmann::json::object() );
        int                  laid = 0;

        for( const nlohmann::json& m : last.value( "members", nlohmann::json::array() ) )
            laid += m.value( "lane", false ) ? 1 : 0;

        frame->DisplayToolMsg( wxString::Format( _( "%s: %d of %s, gap %.2f mm. Click a corner, double-click to finish; "
                                                    ", and . change the gap, Backspace takes a corner back" ),
                                                 what, laid, plural( (int) nets.size(), _( "net" ) ), bus.value( "gap", gap ) ) );
        frame->GetCanvas()->Refresh();
    };

    frame->PushTool( aEvent );
    Activate();
    controls->ShowCursor( true );
    controls->SetAutoPan( true );
    frame->DisplayToolMsg( wxString::Format( _( "%s: move away from the pads; click to set a corner" ), what ) );

    PT at;

    while( TOOL_EVENT* evt = Wait() )
    {
        frame->GetCanvas()->SetCurrentCursor( KICURSOR::PENCIL );
        at = mm( controls->GetMousePosition() );

        if( evt->IsCancelInteractive() || evt->IsActivate() )
        {
            break;
        }
        else if( evt->IsDblClick( BUT_LEFT ) || evt->IsAction( &ACTIONS::finishInteractive )
                 || ( evt->IsKeyPressed() && ( evt->KeyCode() == WXK_RETURN || evt->KeyCode() == WXK_NUMPAD_ENTER ) ) )
        {
            done = true;
        }
        else if( evt->IsClick( BUT_LEFT ) )
        {
            if( corners.empty() || at != corners.back() )
                corners.push_back( at );

            show( at );
        }
        else if( evt->IsAction( &ACTIONS::deleteLastPoint ) || evt->IsAction( &ACTIONS::doDelete )
                 || ( evt->IsKeyPressed() && evt->KeyCode() == WXK_BACK ) )
        {
            if( !corners.empty() )
                corners.pop_back();

            show( at );
        }
        else if( evt->IsKeyPressed() && ( evt->KeyCode() == ',' || evt->KeyCode() == '.' ) )
        {
            const double now = last.is_object() ? last.value( "bus", nlohmann::json::object() ).value( "gap", gap ) : gap;
            gap = std::clamp( now + ( evt->KeyCode() == '.' ? 0.05 : -0.05 ), 0.0, 10.0 );
            show( at );
        }
        else if( evt->IsMotion() )
        {
            show( at );
        }
        else
        {
            evt->SetPassEvent();
        }

        if( done )
            break;
    }

    view->Remove( &overlay );
    controls->SetAutoPan( false );
    controls->ShowCursor( false );
    frame->DisplayToolMsg( wxEmptyString );
    frame->GetCanvas()->SetCurrentCursor( KICURSOR::ARROW );
    frame->PopTool( aEvent );
    frame->GetCanvas()->Refresh();

    if( !done )
        return 0;

    nlohmann::json res;

    {
        wxBusyCursor busy;
        res = plan( at, true );
    }

    const nlohmann::json items = res.value( "items", nlohmann::json::array() );

    if( items.empty() )
    {
        frame->ShowInfoBarError( what + wxT( ": " )
                                 + ( res.contains( "error" ) ? u8( res["error"].get<std::string>() )
                                                             : wxString( _( "no room for the tracks along that way" ) ) ) );
        return 0;
    }

    commitItems( frame, items, what );

    wxString text = wxString::Format( _( "%s: %d of %s laid, %s%s" ), what, res.value( "routed", 0 ),
                                      plural( res.value( "total", 0 ), _( "net" ) ), plural( res.value( "segments", 0 ), _( "track" ) ),
                                      res.value( "open_end", false ) ? wxString( _( ", ends left open where you stopped" ) )
                                                                     : wxString( _( ", joined to the pads at the end" ) ) );
    frame->SetStatusText( text );

    const nlohmann::json failed = res.value( "failed", nlohmann::json::array() );

    if( !failed.empty() )
        frame->ShowInfoBarWarning( text + wxT( ". " ) + u8( failed[0].value( "net", std::string() ) ) + wxT( ": " )
                                   + u8( failed[0].value( "reason", std::string() ) ) );

    return 0;
}
