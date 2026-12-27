/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 2
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include "sim_live_tool.h"

#include <algorithm>

#include <cmath>

#include <analysis/net_states.h>
#include <base_units.h>
#include <gal/graphics_abstraction_layer.h>
#include <sch_edit_frame.h>
#include <sch_line.h>
#include <sch_pin.h>
#include <sch_screen.h>
#include <sch_symbol.h>
#include <schematic.h>
#include <string_utils.h>
#include <tool/action_manager.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <tools/sch_actions.h>
#include <tools/sch_selection_tool.h>
#include <view/view.h>
#include <view/view_controls.h>
#include <wx/aui/framemanager.h>

#include "sim_live_overlay.h"
#include "sim_live_pane.h"


SIM_LIVE_TOOL::SIM_LIVE_TOOL() :
        SCH_TOOL_BASE<SCH_EDIT_FRAME>( "eeschema.SimLiveTool" ),
        m_pane( nullptr ),
        m_probing( false ),
        m_hasPos( false )
{
}


SIM_LIVE_TOOL::~SIM_LIVE_TOOL()
{
}


bool SIM_LIVE_TOOL::Init()
{
    SCH_TOOL_BASE::Init();

    m_overlay = std::make_unique<SIM_LIVE_OVERLAY>();

    m_toolMgr->GetActionManager()->SetConditions( SCH_ACTIONS::simulateLive, ACTION_CONDITIONS().Check(
                                                                                     [this]( const SELECTION& )
                                                                                     {
                                                                                         return IsPaneShown();
                                                                                     } ) );

    m_frame->Bind( wxEVT_AUI_PANE_CLOSE, &SIM_LIVE_TOOL::onPaneClose, this );

    return true;
}


void SIM_LIVE_TOOL::Reset( RESET_REASON aReason )
{
    SCH_TOOL_BASE::Reset( aReason );

    if( !m_overlay )
        return;

    if( aReason == SHUTDOWN )
    {
        if( getView() && getView()->HasItem( m_overlay.get() ) )
            getView()->Remove( m_overlay.get() );

        m_frame->Unbind( wxEVT_AUI_PANE_CLOSE, &SIM_LIVE_TOOL::onPaneClose, this );
        return;
    }

    if( aReason == SUPERMODEL_RELOAD )
    {
        // Another schematic: the results are not for it.
        m_overlay->Clear();

        if( m_pane )
            m_pane->SchematicChanged();
    }

    if( aReason == MODEL_RELOAD || aReason == SUPERMODEL_RELOAD || aReason == GAL_SWITCH )
    {
        // A sheet change rebuilds the view, which drops the overlay.
        m_overlay->ClearHover();
        m_hasPos = false;

        if( m_probing )
        {
            if( !getView()->HasItem( m_overlay.get() ) )
                getView()->Add( m_overlay.get() );

            updateEstimatedOutlines();
        }
    }
}


bool SIM_LIVE_TOOL::IsPaneShown() const
{
    if( !m_pane )
        return false;

    return const_cast<SCH_EDIT_FRAME*>( m_frame )->GetAuiManager().GetPane( SIM_LIVE_PANE::PaneName() ).IsShown();
}


SIM_LIVE_PANE* SIM_LIVE_TOOL::ensurePane()
{
    if( m_pane )
        return m_pane;

    m_pane = new SIM_LIVE_PANE( m_frame );

    m_frame->GetAuiManager().AddPane( m_pane, EDA_PANE()
                                                      .Name( SIM_LIVE_PANE::PaneName() )
                                                      .Bottom()
                                                      .Layer( 1 )
                                                      .Caption( _( "Simulation" ) )
                                                      .PaneBorder( false )
                                                      .MinSize( m_frame->FromDIP( wxSize( 480, 260 ) ) )
                                                      .BestSize( m_frame->FromDIP( wxSize( 900, 340 ) ) )
                                                      .FloatingSize( m_frame->FromDIP( wxSize( 900, 400 ) ) )
                                                      .CloseButton( true )
                                                      .DestroyOnClose( false )
                                                      .Hide() );

    m_pane->SetOnCursorChanged(
            [this]()
            {
                refreshCanvas();
            } );
    m_pane->SetOnResults(
            [this]()
            {
                m_allIndex = -1;
                updateEstimatedOutlines();
                refreshCanvas();
            } );

    return m_pane;
}


void SIM_LIVE_TOOL::showPane( bool aShow )
{
    ensurePane();

    wxAuiPaneInfo& info = m_frame->GetAuiManager().GetPane( SIM_LIVE_PANE::PaneName() );

    if( info.IsShown() == aShow )
        return;

    info.Show( aShow );
    m_frame->GetAuiManager().Update();
}


void SIM_LIVE_TOOL::onPaneClose( wxAuiManagerEvent& aEvent )
{
    aEvent.Skip();

    if( aEvent.GetPane() && aEvent.GetPane()->name == SIM_LIVE_PANE::PaneName() && m_probing )
        m_toolMgr->PostAction( ACTIONS::cancelInteractive );
}


int SIM_LIVE_TOOL::Simulate( const TOOL_EVENT& aEvent )
{
    showPane( true );

    KIGFX::VIEW_CONTROLS* controls = getViewControls();
    KIGFX::VIEW*          view = getView();

    m_frame->PushTool( aEvent );
    Activate();

    controls->ShowCursor( true );
    controls->SetAutoPan( false );
    controls->CaptureCursor( false );

    m_selectionTool->ClearSelection();

    if( !view->HasItem( m_overlay.get() ) )
        view->Add( m_overlay.get() );

    m_probing = true;
    m_hasPos = false;
    updateEstimatedOutlines();

    bool closePane = false;

    while( TOOL_EVENT* evt = Wait() )
    {
        m_frame->GetCanvas()->SetCurrentCursor( KICURSOR::VOLTAGE_PROBE );

        // the event's own position: the controls' cursor is the previous motion's until it is processed
        VECTOR2I pos = controls->GetCursorPosition( false );

        if( evt->IsMotion() || evt->IsMouseAction() )
            pos = VECTOR2I( evt->Position() );

        if( evt->IsCancelInteractive() || evt->IsActivate() )
        {
            if( evt->IsCancelInteractive() )
                evt->SetPassEvent( false );

            break;
        }
        else if( evt->IsAction( &SCH_ACTIONS::simulateLive ) )
        {
            // The action again ends the mode.
            closePane = true;
            break;
        }
        else if( evt->IsMotion() )
        {
            onHover( pos );
        }
        else if( evt->IsClick( BUT_LEFT ) )
        {
            onClick( pos, evt->Modifier( MD_ALT ) || evt->Modifier( MD_SHIFT ) );
            onHover( pos ); // the readout stays where the click was, also where nothing sends motion
        }
        else if( evt->IsClick( BUT_RIGHT ) )
        {
            // nothing to edit in this mode; keep the probe instead of a context menu
        }
        else
        {
            evt->SetPassEvent();
        }
    }

    m_probing = false;
    clearOverlay();

    if( view->HasItem( m_overlay.get() ) )
        view->Remove( m_overlay.get() );

    m_frame->GetCanvas()->SetCurrentCursor( KICURSOR::ARROW );
    m_frame->GetCanvas()->Refresh();
    m_frame->PopTool( aEvent );

    if( closePane )
        showPane( false );

    return 0;
}


SIM_LIVE_TOOL::HIT SIM_LIVE_TOOL::hitTest( const VECTOR2I& aPos )
{
    HIT             hit;
    SCH_SHEET_PATH& sheet = m_frame->GetCurrentSheet();

    if( EDA_ITEM* node = m_selectionTool->GetNode( aPos ) )
    {
        SCH_ITEM* item = static_cast<SCH_ITEM*>( node );
        hit.item = item;

        if( item->Type() == SCH_PIN_T )
        {
            hit.pin = static_cast<SCH_PIN*>( item );
            hit.symbol = dynamic_cast<SCH_SYMBOL*>( hit.pin->GetParentSymbol() );
        }
        else if( item->Type() == SCH_LINE_T && static_cast<SCH_LINE*>( item )->IsWire() )
        {
            hit.wire = static_cast<SCH_LINE*>( item );
        }

        if( !item->HasBusConnection( &sheet ) )
        {
            if( std::optional<wxString> net = item->GetConnectionName( &sheet ) )
                hit.net = *net;
        }

        if( !hit.net.IsEmpty() || hit.pin )
            return hit;
    }

    // A part body
    for( SCH_ITEM* item : m_frame->GetScreen()->Items().Overlapping( SCH_SYMBOL_T, aPos ) )
    {
        SCH_SYMBOL* symbol = static_cast<SCH_SYMBOL*>( item );

        if( symbol->GetBodyBoundingBox().Contains( aPos ) && !symbol->GetRef( &sheet ).StartsWith( '#' ) )
        {
            hit = HIT();
            hit.item = symbol;
            hit.symbol = symbol;
            return hit;
        }
    }

    return HIT();
}


wxString SIM_LIVE_TOOL::approx( const wxString& aRef ) const
{
    if( m_pane && m_pane->HasEngine() && m_pane->Engine().IsEstimated( aRef ) )
        return wxS( "~" );

    return wxEmptyString;
}


bool SIM_LIVE_TOOL::netHasEstimate( const wxString& aNet ) const
{
    if( !m_pane || !m_pane->HasEngine() || m_pane->Engine().GetEstimates().empty() )
        return false;

    SCH_SHEET_PATH& sheet = m_frame->GetCurrentSheet();

    for( SCH_ITEM* item : m_frame->GetScreen()->Items().OfType( SCH_SYMBOL_T ) )
    {
        SCH_SYMBOL* symbol = static_cast<SCH_SYMBOL*>( item );

        if( !m_pane->Engine().IsEstimated( symbol->GetRef( &sheet ) ) )
            continue;

        for( SCH_PIN* pin : symbol->GetPins( &sheet ) )
        {
            std::optional<wxString> net = pin->GetConnectionName( &sheet );

            if( net && *net == aNet )
                return true;
        }
    }

    return false;
}


void SIM_LIVE_TOOL::onHover( const VECTOR2I& aPos )
{
    m_lastPos = aPos;
    m_hasPos = true;

    HIT             hit = hitTest( aPos );
    SCH_SHEET_PATH& sheet = m_frame->GetCurrentSheet();
    wxArrayString   lines;

    std::vector<SIM_LIVE_OVERLAY::SEGMENT> segments;

    bool haveResults = m_pane && m_pane->HasEngine() && m_pane->Engine().HasResults();

    std::vector<SIM_LIVE_OVERLAY::TAG> tags;
    bool                               ac = haveResults && ( m_pane->Engine().GetSimType() == ST_AC
                                                             || m_pane->Engine().GetSimType() == ST_NOISE );

    // after a run (not AC: magnitudes have no direction) every wire shows its current and every net its voltage
    if( haveResults && !ac )
        allNets( segments, tags );

    for( SIM_LIVE_OVERLAY::SEGMENT& s : segments )
        s.hovered = hit.wire && hit.wire->m_Uuid == s.seg.wire;

    const bool allShown = !segments.empty();

    if( !hit.item )
    {
    }
    else if( !haveResults )
    {
        lines.Add( _( "Run an analysis in the Simulation pane to see values here" ) );
    }
    else
    {
        SIM_LIVE_ENGINE& engine = m_pane->Engine();
        int              index = m_pane->GetCursorIndex();
        wxString         mag = ac ? wxS( "|" ) : wxString();
        double           value = 0.0;

        if( !hit.net.IsEmpty() )
        {
            wxString vSignal = SIM_LIVE_ENGINE::NetSignal( hit.net );
            wxString vText = engine.GetValue( vSignal, index, &value )
                                     ? SIM_LIVE_ENGINE::FormatValue( value, wxS( "V" ) )
                                     : wxString( wxS( "--" ) );

            lines.Add( wxString::Format( wxS( "%s: %s%s" ), UnescapeString( hit.net ),
                                         netHasEstimate( hit.net ) && vText != wxS( "--" ) ? wxS( "~" ) : wxS( "" ),
                                         vText ) );

            wxString approxNet = netHasEstimate( hit.net ) ? wxS( "~" ) : wxS( "" );

            for( const SIM_LIVE_SEGMENT& seg : engine.WireCurrents( sheet, hit.net, index ) )
            {
                SIM_LIVE_OVERLAY::SEGMENT s;
                s.seg = seg;
                s.hovered = hit.wire && hit.wire->m_Uuid == seg.wire;

                if( std::isfinite( seg.current ) )
                    s.label = approxNet + SIM_LIVE_ENGINE::FormatValue( std::abs( seg.current ), wxS( "A" ) );

                if( s.hovered )
                {
                    lines.Add( std::isfinite( seg.current )
                                       ? wxString::Format( _( "Current in this wire: %s" ), s.label )
                                       : wxString( _( "Current in this wire: not known" ) ) );
                }

                if( !allShown )
                    segments.push_back( s );
            }
        }

        if( hit.pin && hit.symbol )
        {
            wxString ref = hit.symbol->GetRef( &sheet );
            wxString signal;
            double   sign = 1.0;

            if( engine.PinSignal( ref, hit.pin->GetNumber(), &signal, &sign )
                && engine.GetValue( signal, index, &value ) )
            {
                lines.Add( wxString::Format( _( "Into %s pin %s: %s%s%s" ), ref, hit.pin->GetNumber(), approx( ref ),
                                             mag,
                                             SIM_LIVE_ENGINE::FormatValue( ac ? value : value * sign, wxS( "A" ) ) ) );
            }
            else
            {
                lines.Add( wxString::Format( _( "%s pin %s: no current from ngspice" ), ref, hit.pin->GetNumber() ) );
            }
        }
        else if( hit.symbol )
        {
            wxString ref = hit.symbol->GetRef( &sheet );
            wxString signal = engine.PowerSignal( ref );

            if( !signal.IsEmpty() && engine.GetValue( signal, index, &value ) )
            {
                lines.Add( wxString::Format( _( "%s dissipates %s%s" ), ref, approx( ref ),
                                             SIM_LIVE_ENGINE::FormatValue( value, wxS( "W" ) ) ) );
            }
            else
            {
                lines.Add( wxString::Format( _( "%s: no power from ngspice" ), ref ) );
            }
        }

        if( hit.symbol )
        {
            wxString source;

            if( engine.IsEstimated( hit.symbol->GetRef( &sheet ), &source ) )
                lines.Add( wxString::Format( _( "Model estimated from %s" ), source ) );
        }

        wxString cursor = m_pane->CursorLabel();

        if( !cursor.IsEmpty() )
            lines.Add( wxS( "@ " ) + cursor );
    }

    // the states the net can be in (common/analysis/net_states): static, so shown before any run too
    if( hit.item && !hit.net.IsEmpty() && m_pane )
    {
        wxString                        note;
        std::vector<SIM_LIVE_NET_STATE> states = m_pane->Engine().NetStates( hit.net, m_pane->GetCursorIndex(), &note );
        const size_t                    shown = std::min<size_t>( states.size(), 6 );

        if( shown )
            lines.Add( _( "Possible states:" ) );

        for( size_t i = 0; i < shown; ++i )
        {
            const SIM_LIVE_NET_STATE& st = states[i];
            lines.Add( wxString::Format( wxS( "  %s: %s%s%s" ), st.name, st.value,
                                         st.reads.IsEmpty() ? wxString() : wxS( ", " ) + st.reads,
                                         st.now ? _( " (now)" ) : wxString() ) );
        }

        if( states.size() > shown )
            lines.Add( wxString::Format( _( "  and %d more: select the net's probe for all" ),
                                         (int) ( states.size() - shown ) ) );
    }

    m_overlay->SetSegments( std::move( segments ) );
    m_overlay->SetTags( std::move( tags ) );
    m_overlay->SetReadout( aPos, lines );
    getView()->Update( m_overlay.get() );
}


void SIM_LIVE_TOOL::onClick( const VECTOR2I& aPos, bool aSegment )
{
    HIT             hit = hitTest( aPos );
    SCH_SHEET_PATH& sheet = m_frame->GetCurrentSheet();

    if( !hit.item || !m_pane )
        return;

    SIM_LIVE_ENGINE&     engine = m_pane->Engine();
    SIM_LIVE_PANE::PROBE probe;

    if( hit.pin && hit.symbol )
    {
        wxString ref = hit.symbol->GetRef( &sheet );
        wxString signal;
        double   sign = 1.0;

        if( !engine.PinSignal( ref, hit.pin->GetNumber(), &signal, &sign ) )
        {
            m_frame->ShowInfoBarMsg( engine.HasResults() ? wxString::Format( _( "ngspice gives no current for "
                                                                                "%s pin %s." ),
                                                                             ref, hit.pin->GetNumber() )
                                                         : wxString( _( "Run an analysis first, then click "
                                                                        "the pin again." ) ),
                                     true );
            return;
        }

        probe.kind = SIM_LIVE_PANE::PROBE_PIN_CURRENT;
        probe.label = wxString::Format( wxS( "I(%s:%s)" ), ref, hit.pin->GetNumber() );
        probe.signal = signal;
        probe.sign = sign;
        probe.ref = ref;
        probe.net = hit.net;
    }
    else if( hit.wire && aSegment && !hit.net.IsEmpty() )
    {
        VECTOR2I mid = ( hit.wire->GetStartPoint() + hit.wire->GetEndPoint() ) / 2;

        probe.kind = SIM_LIVE_PANE::PROBE_SEGMENT_CURRENT;
        probe.label = wxString::Format( wxS( "I(%s @ %s, %s)" ), UnescapeString( hit.net ),
                                        EDA_UNIT_UTILS::UI::StringFromValue( schIUScale, EDA_UNITS::MM, mid.x ),
                                        EDA_UNIT_UTILS::UI::StringFromValue( schIUScale, EDA_UNITS::MM, mid.y ) );
        probe.sheet = sheet;
        probe.net = hit.net;
        probe.wire = hit.wire->m_Uuid;
    }
    else if( !hit.net.IsEmpty() )
    {
        probe.kind = SIM_LIVE_PANE::PROBE_VOLTAGE;
        probe.net = hit.net;
        probe.signal = SIM_LIVE_ENGINE::NetSignal( hit.net );
        probe.label = wxString::Format( wxS( "V(%s)" ), UnescapeString( hit.net ) );
    }
    else if( hit.symbol )
    {
        wxString ref = hit.symbol->GetRef( &sheet );
        wxString signal = engine.PowerSignal( ref );

        if( signal.IsEmpty() )
        {
            m_frame->ShowInfoBarMsg( engine.HasResults()
                                             ? wxString::Format( _( "ngspice gives no power for %s." ), ref )
                                             : wxString( _( "Run an analysis first, then click the part "
                                                            "again." ) ),
                                     true );
            return;
        }

        probe.kind = SIM_LIVE_PANE::PROBE_POWER;
        probe.signal = signal;
        probe.label = wxString::Format( wxS( "P(%s)" ), ref );
        probe.ref = ref;
    }
    else
    {
        return;
    }

    m_pane->AddProbe( probe );
}


void SIM_LIVE_TOOL::refreshCanvas()
{
    if( !m_probing )
        return;

    // m_lastPos is (0, 0) until the mouse moves: nothing is hovered there, the run's values still show
    onHover( m_lastPos );

    // a run or a scrub comes from the pane, not a canvas event: nothing else repaints the canvas
    m_frame->GetCanvas()->Refresh();
}


void SIM_LIVE_TOOL::allNets( std::vector<SIM_LIVE_OVERLAY::SEGMENT>& aSegments,
                             std::vector<SIM_LIVE_OVERLAY::TAG>&     aTags )
{
    SIM_LIVE_ENGINE& engine = m_pane->Engine();
    SCH_SHEET_PATH&  sheet = m_frame->GetCurrentSheet();
    int              index = m_pane->GetCursorIndex();

    if( m_allIndex != index || m_allSheet != sheet.Path() )
    {
        m_allSegments.clear();
        m_allTags.clear();

        std::map<wxString, VECTOR2I> nets; // net -> where its voltage goes: its first wire's middle

        for( SCH_ITEM* item : m_frame->GetScreen()->Items().OfType( SCH_LINE_T ) )
        {
            SCH_LINE* line = static_cast<SCH_LINE*>( item );

            if( !line->IsWire() )
                continue;

            if( std::optional<wxString> net = line->GetConnectionName( &sheet ); net && !net->IsEmpty() )
                nets.emplace( *net, ( line->GetStartPoint() + line->GetEndPoint() ) / 2 );
        }

        for( const auto& [net, pos] : nets )
        {
            // "≈", not "~": on the canvas a tilde reads as a minus sign
            wxString approx = netHasEstimate( net ) ? wxString( wxS( "\u2248" ) ) : wxString();

            for( const SIM_LIVE_SEGMENT& seg : engine.WireCurrents( sheet, net, index ) )
            {
                SIM_LIVE_OVERLAY::SEGMENT s;
                s.seg = seg;

                if( std::isfinite( seg.current ) )
                    s.label = approx + SIM_LIVE_ENGINE::FormatValue( std::abs( seg.current ), wxS( "A" ) );

                m_allSegments.push_back( s );
            }

            double value = 0.0;

            // ground is 0 V by definition: a tag on every ground wire is clutter
            if( !NET_STATES::IsGroundName( UnescapeString( net ).ToStdString() )
                && engine.GetValue( SIM_LIVE_ENGINE::NetSignal( net ), index, &value ) )
            {
                m_allTags.push_back( { pos, approx + SIM_LIVE_ENGINE::FormatValue( value, wxS( "V" ) ) } );
            }
        }

        m_allIndex = index;
        m_allSheet = sheet.Path();
    }

    aSegments = m_allSegments;
    aTags = m_allTags;
}


void SIM_LIVE_TOOL::updateEstimatedOutlines()
{
    std::vector<BOX2I> boxes;

    if( m_pane && m_pane->HasEngine() )
    {
        SCH_SHEET_PATH& sheet = m_frame->GetCurrentSheet();

        for( SCH_ITEM* item : m_frame->GetScreen()->Items().OfType( SCH_SYMBOL_T ) )
        {
            SCH_SYMBOL* symbol = static_cast<SCH_SYMBOL*>( item );

            if( m_pane->Engine().IsEstimated( symbol->GetRef( &sheet ) ) )
                boxes.push_back( symbol->GetBodyBoundingBox() );
        }
    }

    m_overlay->SetEstimatedOutlines( std::move( boxes ) );

    if( getView()->HasItem( m_overlay.get() ) )
        getView()->Update( m_overlay.get() );
}


void SIM_LIVE_TOOL::clearOverlay()
{
    m_overlay->Clear();

    if( getView()->HasItem( m_overlay.get() ) )
        getView()->Update( m_overlay.get() );
}


void SIM_LIVE_TOOL::setTransitions()
{
    Go( &SIM_LIVE_TOOL::Simulate, SCH_ACTIONS::simulateLive.MakeEvent() );
}
