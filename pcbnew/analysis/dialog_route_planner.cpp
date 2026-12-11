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

#include "dialog_route_planner.h"

#include <algorithm>
#include <wx/button.h>
#include <cmath>
#include <memory>

#include <board.h>
#include <footprint.h>
#include <lset.h>
#include <pcb_edit_frame.h>
#include <pcb_draw_panel_gal.h>
#include <tools/pcb_selection_tool.h>
#include <tool/tool_manager.h>
#include <view/view.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/listctrl.h>
#include <wx/sizer.h>
#include <wx/statbox.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>

#include "autoroute/ar_model.h"
#include "autoroute/ar_router.h"

using json = nlohmann::json;

namespace
{

struct PLANNER_SETTINGS
{
    int      scope = 0;
    wxString nets;
    double   time = 4;
    bool     show = true, corridors = true;
} s_rp;


wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}


wxString mm( const json& v )
{
    if( !v.is_number() )
        return wxEmptyString;

    double d = std::round( v.get<double>() * 100 ) / 100;
    return wxString::Format( wxS( "%g" ), d );
}


std::string str( const json& j, const char* k )
{
    return j.contains( k ) && j[k].is_string() ? j[k].get<std::string>() : std::string();
}


bool xy( const json& j, double& x, double& y )
{
    if( !j.is_array() || j.size() < 2 || !j[0].is_number() || !j[1].is_number() )
        return false;

    x = j[0].get<double>();
    y = j[1].get<double>();
    return true;
}


bool parseXY( const wxString& aText, double& x, double& y )
{
    wxString t = aText;
    t.Replace( wxS( ";" ), wxS( "," ) );
    wxString a = t.BeforeFirst( ',' ).Trim().Trim( false ), b = t.AfterFirst( ',' ).Trim().Trim( false );
    return !a.IsEmpty() && !b.IsEmpty() && a.ToCDouble( &x ) && b.ToCDouble( &y );
}


/// Green for an easy connection, through amber, to red for the hardest.
KIGFX::COLOR4D difficultyColour( double d, double aAlpha )
{
    const double t = std::clamp( d / 90.0, 0.0, 1.0 );

    if( t < 0.5 )
        return KIGFX::COLOR4D( ( 60 + t * 2 * 185 ) / 255.0, 190 / 255.0, 90 / 255.0, aAlpha );

    return KIGFX::COLOR4D( 245 / 255.0, ( 190 - ( t - 0.5 ) * 2 * 130 ) / 255.0, 60 / 255.0, aAlpha );
}


const KIGFX::COLOR4D BLOCK( 230 / 255.0, 60 / 255.0, 60 / 255.0, 0.95 );
const KIGFX::COLOR4D HOT( 245 / 255.0, 120 / 255.0, 30 / 255.0, 0.9 );
const KIGFX::COLOR4D PROBE( 90 / 255.0, 160 / 255.0, 240 / 255.0, 0.95 );
const KIGFX::COLOR4D VIA( 80 / 255.0, 200 / 255.0, 120 / 255.0, 0.95 );


wxString blockerText( const json& b )
{
    std::string what = str( b, "what" );
    std::string s = what;

    if( b.contains( "pad" ) )
        s = "pad " + str( b, "pad" );
    else if( what == "track" || what == "via" || what == "pour" )
        s += " of " + ( str( b, "net" ).empty() ? std::string( "no net" ) : str( b, "net" ) );

    if( b.contains( "gap" ) && b.contains( "need" ) )
        s += " (" + mm( b["gap"] ).ToStdString() + " of " + mm( b["need"] ).ToStdString() + " mm)";

    return u8( s );
}

} // namespace


DIALOG_ROUTE_PLANNER::DIALOG_ROUTE_PLANNER( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Route Planner" ), false )
{
    wxStaticBoxSizer* sb = box( m_left, m_leftSizer, _( "Plan" ) );
    m_scope = choiceRow( m_left, sb, _( "Connections:" ) );
    m_scope->Append( _( "Whole board" ) );
    m_scope->Append( _( "Of the selected footprint" ) );
    m_scope->Append( _( "In the visible area" ) );
    m_scope->SetSelection( s_rp.scope );
    m_nets = textRow( m_left, sb, _( "Only nets:" ), s_rp.nets, _( "Net names, comma separated; empty for every net" ) );
    m_time = textRow( m_left, sb, _( "Search time (s):" ), wxString::Format( wxS( "%g" ), s_rp.time ),
                      _( "How long the planner may try connections alone; the rest are marked not tried" ) );

    wxStaticBoxSizer* pb = box( m_left, m_leftSizer, _( "Probe a line" ) );
    m_probeFrom = textRow( m_left, pb, _( "From x, y (mm):" ), wxEmptyString );
    m_probeTo = textRow( m_left, pb, _( "To x, y (mm):" ), wxEmptyString );
    m_probeLayer = choiceRow( m_left, pb, _( "Layer:" ) );
    m_probeLayer->Append( _( "Every copper layer" ) );

    for( PCB_LAYER_ID l : m_frame->GetBoard()->GetEnabledLayers().CuStack() )
        m_probeLayer->Append( LSET::Name( l ) );

    m_probeLayer->SetSelection( 0 );

    m_showOnBoard = new wxCheckBox( m_left, wxID_ANY, _( "Show on the board" ) );
    m_showOnBoard->SetValue( s_rp.show );
    m_leftSizer->Add( m_showOnBoard, 0, wxALL, 4 );
    m_corridors = new wxCheckBox( m_left, wxID_ANY, _( "Draw every corridor (else the selected one)" ) );
    m_corridors->SetValue( s_rp.corridors );
    m_leftSizer->Add( m_corridors, 0, wxALL, 4 );

    note( m_left, m_leftSizer,
          _( "Nothing is laid. The planner reads the board as the router does, plans every open connection on a coarse "
             "grid of tiles and tries each one alone on the board as it stands. Route in the order given: pairs and "
             "critical nets first, then the connections with the fewest ways through. A connection that cannot be made "
             "even alone needs something moved first; the straight line between its pads says what is in the way." ) );

    m_order = list( m_right, m_rightSizer, _( "Route order" ),
                    { _( "#" ), _( "Net" ), _( "From → To" ), _( "mm" ), _( "Alone" ), _( "Difficulty" ), _( "Why" ) }, 200 );
    m_order->SetColumnWidth( 0, FromDIP( 40 ) );
    m_order->SetColumnWidth( 2, FromDIP( 170 ) );
    m_order->SetColumnWidth( 6, FromDIP( 320 ) );
    m_blocked = list( m_right, m_rightSizer, _( "Blocked: needs something moved" ),
                      { _( "Net" ), _( "From → To" ), _( "Layer" ), _( "In the way" ) }, 110 );
    m_blocked->SetColumnWidth( 1, FromDIP( 170 ) );
    m_blocked->SetColumnWidth( 3, FromDIP( 420 ) );
    m_hot = list( m_right, m_rightSizer, _( "Congested (the plan could not fit)" ),
                  { _( "At" ), _( "Layer" ), _( "Over (mm)" ), _( "Nets" ) }, 100 );
    m_hot->SetColumnWidth( 3, FromDIP( 420 ) );

    m_runButton->SetLabel( _( "Plan" ) );

    m_showOnBoard->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_rp.show = m_showOnBoard->GetValue(); restyle(); } );
    m_corridors->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_rp.corridors = m_corridors->GetValue(); restyle(); } );

    for( wxListCtrl* l : { m_order, m_blocked, m_hot } )
        l->Bind( wxEVT_LIST_ITEM_SELECTED, [this, l]( wxListEvent& e ) { picked( l, e.GetIndex() ); } );

    SetSize( FromDIP( wxSize( 1180, 760 ) ) );
    CallAfter( [this]() { run(); } );
}


json DIALOG_ROUTE_PLANNER::request()
{
    json req = { { "kind", "route_plan" } };

    s_rp.scope = std::max( 0, m_scope->GetSelection() );
    s_rp.nets = m_nets->GetValue();
    s_rp.time = std::clamp( numOf( m_time, 4 ), 0.0, 120.0 );
    req["time_s"] = s_rp.time;

    if( s_rp.scope == 1 )
    {
        m_scopeRef.clear();

        for( EDA_ITEM* it : m_frame->GetToolManager()->GetTool<PCB_SELECTION_TOOL>()->GetSelection() )
        {
            if( it->Type() == PCB_FOOTPRINT_T )
            {
                m_scopeRef = static_cast<FOOTPRINT*>( it )->GetReference().ToStdString();
                break;
            }

            if( FOOTPRINT* fp = static_cast<BOARD_ITEM*>( it )->GetParentFootprint() )
            {
                m_scopeRef = fp->GetReference().ToStdString();
                break;
            }
        }

        if( !m_scopeRef.empty() )
            req["ref"] = m_scopeRef;
    }
    else if( s_rp.scope == 2 )
    {
        BOX2D v = m_frame->GetCanvas()->GetView()->GetViewport();
        req["box"] = { v.GetLeft() / 1e6, v.GetTop() / 1e6, v.GetRight() / 1e6, v.GetBottom() / 1e6 };
    }

    json nets = json::array();

    for( wxString n : wxSplit( s_rp.nets, ',' ) )
    {
        n.Trim().Trim( false );

        if( !n.IsEmpty() )
            nets.push_back( n.ToStdString( wxConvUTF8 ) );
    }

    if( !nets.empty() )
        req["nets"] = nets;

    double fx, fy, tx, ty;

    if( parseXY( m_probeFrom->GetValue(), fx, fy ) && parseXY( m_probeTo->GetValue(), tx, ty ) )
    {
        json p = { { "from", { fx, fy } }, { "to", { tx, ty } } };

        if( m_probeLayer->GetSelection() > 0 )
            p["layer"] = m_probeLayer->GetStringSelection().ToStdString();

        req["probes"] = json::array( { p } );
    }

    return req;
}


std::function<void()> DIALOG_ROUTE_PLANNER::prepareRun( wxString& aError )
{
    m_req = request();

    if( s_rp.scope == 1 && !m_req.contains( "ref" ) )
    {
        aError = _( "Select a footprint first, or plan the whole board." );
        return nullptr;
    }

    // the board is read here, on the main thread; the planning runs on the worker on that copy
    std::shared_ptr<ANALYSIS::AR::MDoc> doc( ANALYSIS::AR::ReadModel( m_frame->GetBoard() ).release() );
    json                                req = m_req;

    return [this, doc, req]()
    {
        m_pending = ANALYSIS::AR::RoutePlanOnModel( *doc, req );
    };
}


void DIALOG_ROUTE_PLANNER::showResult()
{
    m_res = m_pending;
    m_selList = nullptr;
    m_selRow = -1;

    for( wxListCtrl* l : { m_order, m_blocked, m_hot } )
        l->DeleteAllItems();

    if( !m_jobError.IsEmpty() || m_res.contains( "error" ) )
    {
        wxString e = !m_jobError.IsEmpty() ? m_jobError : u8( str( m_res, "error" ) );
        setSummary( wxS( "<font color='#cc3333'>" ) + esc( e.ToStdString( wxConvUTF8 ) ) + wxS( "</font>" ) );
        restyle();
        return;
    }

    auto ends = []( const json& c ) { return u8( str( c, "from" ) + " → " + str( c, "to" ) ); };

    for( const json& c : m_res.value( "order", json::array() ) )
    {
        long i = m_order->InsertItem( m_order->GetItemCount(), wxString::Format( wxS( "%d" ), c.value( "order", 0 ) ) );
        m_order->SetItem( i, 1, u8( str( c, "net" ) ) );
        m_order->SetItem( i, 2, ends( c ) );
        m_order->SetItem( i, 3, mm( c["mm"] ) );

        wxString alone = u8( str( c, "alone" ) );

        if( str( c, "alone" ) == "routes" )
            alone = wxString::Format( _( "%s mm, %d via(s)" ), mm( c["alone_mm"] ), c.value( "alone_vias", 0 ) );

        m_order->SetItem( i, 4, alone );
        m_order->SetItem( i, 5, wxString::Format( wxS( "%d" ), c.value( "difficulty", 0 ) ) );

        wxString why;

        for( const json& w : c.value( "why", json::array() ) )
            why += ( why.IsEmpty() ? wxString() : wxString( wxS( "; " ) ) ) + u8( w.get<std::string>() );

        m_order->SetItem( i, 6, why );
        m_order->SetItemTextColour( i, difficultyColour( c.value( "difficulty", 0 ), 1 ).Darkened( 0.3 ).ToColour() );
    }

    for( const json& c : m_res.value( "blocked", json::array() ) )
    {
        long     i = m_blocked->InsertItem( m_blocked->GetItemCount(), u8( str( c, "net" ) ) );
        wxString way;
        wxString layer;

        m_blocked->SetItem( i, 1, ends( c ) );

        if( c.contains( "straight_line" ) )
        {
            layer = u8( str( c["straight_line"], "layer" ) );

            for( const json& b : c["straight_line"].value( "blocked_by", json::array() ) )
                way += ( way.IsEmpty() ? wxString() : wxString( wxS( ", " ) ) ) + blockerText( b );
        }

        if( way.IsEmpty() )
            way = u8( c.contains( "detail" ) ? str( c, "detail" ) : std::string( "no way out of a pad" ) );

        m_blocked->SetItem( i, 2, layer );
        m_blocked->SetItem( i, 3, way );
    }

    for( const json& h : m_res.value( "hot", json::array() ) )
    {
        double x = 0, y = 0;
        xy( h["at"], x, y );
        long     i = m_hot->InsertItem( m_hot->GetItemCount(), mm( x ) + wxS( ", " ) + mm( y ) );
        wxString nets;

        for( const json& n : h.value( "nets", json::array() ) )
            nets += ( nets.IsEmpty() ? wxString() : wxString( wxS( ", " ) ) ) + u8( n.get<std::string>() );

        m_hot->SetItem( i, 1, u8( str( h, "layer" ) ) );
        m_hot->SetItem( i, 2, mm( h["over_mm"] ) );
        m_hot->SetItem( i, 3, nets );
    }

    // the verdict
    int      open = m_res.value( "in_scope", 0 );
    wxString html;

    if( open == 0 )
    {
        html = _( "Nothing to route here: every connection in scope is made." );
    }
    else
    {
        html = wxString::Format( _( "<b>%d open connection(s)</b>: %d route alone on the board as it stands, %d are "
                                    "blocked and %d have a closed-in pad." ),
                                 open, m_res.value( "routes_alone", 0 ), m_res.value( "blocked_alone", 0 ),
                                 m_res.value( "sealed", 0 ) );

        if( m_res.value( "not_tried", 0 ) > 0 )
            html += wxString::Format( _( " %d were not tried in the time given." ), m_res.value( "not_tried", 0 ) );

        double over = m_res.value( "overflow_mm", 0.0 );

        html += wxS( "<br>" );
        html += over > 0 ? wxString::Format( _( "The coarse plan cannot fit everything: %s mm of track over capacity in "
                                                "%d place(s). Use another layer there, or widen the channel." ),
                                             mm( over ), (int) m_res.value( "hot", json::array() ).size() )
                         : _( "The coarse plan fits every connection on the board's layers." );
    }

    for( const json& p : m_res.value( "probes", json::array() ) )
    {
        html += wxS( "<br><b>" ) + _( "Probe" ) + wxS( ":</b> " );

        if( p.contains( "error" ) )
        {
            html += esc( str( p, "error" ) );
            continue;
        }

        wxString clear;

        for( const json& l : p.value( "clear_on", json::array() ) )
            clear += ( clear.IsEmpty() ? wxString() : wxString( wxS( ", " ) ) ) + u8( l.get<std::string>() );

        if( !clear.IsEmpty() )
            html += wxString::Format( _( "clear on %s. " ), clear );

        for( const json& per : p.value( "blocked", json::array() ) )
        {
            wxString way;

            for( const json& b : per.value( "blocked_by", json::array() ) )
                way += ( way.IsEmpty() ? wxString() : wxString( wxS( ", " ) ) ) + blockerText( b );

            html += wxString::Format( _( "On %s: %s. " ), u8( str( per, "layer" ) ), esc( way.ToStdString( wxConvUTF8 ) ) );
        }

        if( p.contains( "via_sites" ) && !p["via_sites"].empty() )
        {
            double x = 0, y = 0;
            xy( p["via_sites"][0], x, y );
            html += wxString::Format( _( "A via fits at %s, %s." ), mm( x ), mm( y ) );
        }
    }

    html += wxString::Format( wxS( "<br><font color='#888888'>%s</font>" ),
                              wxString::Format( _( "Tiles of %s mm, grid %s mm, %d ms." ), mm( m_res["tile"] ),
                                                mm( m_res["grid"] ), m_res.value( "ms", 0 ) ) );
    setSummary( html );
    restyle();
}


void DIALOG_ROUTE_PLANNER::restyle()
{
    std::vector<ANALYSIS_OVERLAY::PIN> pins;
    std::vector<ANALYSIS_OVERLAY::SEG> segs;

    if( m_res.is_object() && !m_res.contains( "error" ) )
    {
        auto corridor = [&]( const json& c, bool sel )
        {
            double fx, fy, tx, ty;

            if( !xy( c["from_at"], fx, fy ) || !xy( c["to_at"], tx, ty ) )
                return;

            KIGFX::COLOR4D col = difficultyColour( c.value( "difficulty", 0 ), sel ? 1.0 : 0.55 );
            double         w = sel ? 0.35 : 0.15;
            double         px = fx, py = fy;

            for( const json& q : c.value( "corridor", json::array() ) )
            {
                double x, y;

                if( !xy( q, x, y ) )
                    continue;

                segs.push_back( { px, py, x, y, w, col } );
                px = x;
                py = y;
            }

            segs.push_back( { px, py, tx, ty, w, col } );

            if( sel )
            {
                pins.push_back( { fx, fy, 0.6, 0.12, col, false } );
                pins.push_back( { tx, ty, 0.6, 0.12, col, false } );
            }
        };

        const json order = m_res.value( "order", json::array() );

        for( size_t i = 0; i < order.size(); i++ )
        {
            bool sel = m_selList == m_order && (long) i == m_selRow;

            if( sel || m_corridors->GetValue() )
                corridor( order[i], sel );
        }

        const json blocked = m_res.value( "blocked", json::array() );

        for( size_t i = 0; i < blocked.size(); i++ )
        {
            const json& c = blocked[i];
            bool        sel = m_selList == m_blocked && (long) i == m_selRow;
            double      fx, fy, tx, ty;

            if( !xy( c["from_at"], fx, fy ) || !xy( c["to_at"], tx, ty ) )
                continue;

            segs.push_back( { fx, fy, tx, ty, sel ? 0.3 : 0.12, BLOCK } );

            if( c.contains( "straight_line" ) )
            {
                for( const json& b : c["straight_line"].value( "blocked_by", json::array() ) )
                {
                    double x, y;

                    if( xy( b["at"], x, y ) )
                        pins.push_back( { x, y, sel ? 0.7 : 0.45, sel ? 0.14 : 0.08, BLOCK, true } );
                }
            }
        }

        const json hot = m_res.value( "hot", json::array() );

        for( size_t i = 0; i < hot.size(); i++ )
        {
            double x, y;
            bool   sel = m_selList == m_hot && (long) i == m_selRow;

            // the congested places with the whole plan; with one connection picked only the one picked here
            if( ( sel || m_corridors->GetValue() ) && xy( hot[i]["at"], x, y ) )
                pins.push_back( { x, y, sel ? 1.0 : 0.6, sel ? 0.2 : 0.1, HOT, false } );
        }

        for( const json& p : m_res.value( "probes", json::array() ) )
        {
            double fx, fy, tx, ty;

            if( !xy( p["from"], fx, fy ) || !xy( p["to"], tx, ty ) )
                continue;

            segs.push_back( { fx, fy, tx, ty, 0.2, PROBE } );

            for( const json& per : p.value( "blocked", json::array() ) )
            {
                for( const json& b : per.value( "blocked_by", json::array() ) )
                {
                    double x, y;

                    if( xy( b["at"], x, y ) )
                        pins.push_back( { x, y, 0.5, 0.1, BLOCK, true } );
                }
            }

            for( const json& v : p.value( "via_sites", json::array() ) )
            {
                double x, y;

                if( xy( v, x, y ) )
                    pins.push_back( { x, y, 0.35, 0.1, VIA, false } );
            }
        }
    }

    setPins( std::move( pins ), std::move( segs ) );
}


void DIALOG_ROUTE_PLANNER::picked( wxListCtrl* aList, long aRow )
{
    m_selList = aList;
    m_selRow = aRow;

    const char* key = aList == m_order ? "order" : aList == m_blocked ? "blocked" : "hot";
    const json  rows = m_res.value( key, json::array() );

    if( aRow >= 0 && aRow < (long) rows.size() )
    {
        const json& r = rows[aRow];
        double      fx, fy, tx, ty;

        if( aList == m_hot && xy( r["at"], fx, fy ) )
        {
            focusOn( fx, fy );
        }
        else if( xy( r["from_at"], fx, fy ) && xy( r["to_at"], tx, ty ) )
        {
            focusOn( ( fx + tx ) / 2, ( fy + ty ) / 2 );
        }
    }

    restyle();
}
