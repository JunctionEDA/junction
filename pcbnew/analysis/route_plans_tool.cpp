/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 3
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

#include "route_plans_tool.h"
#include "bga_fanout.h"
#include "retrace.h"
#include "dialog_autoroute.h"
#include "bus_tune.h"
#include "dialog_constraint_manager.h"
#include "dialog_inspect_checks.h"
#include <collab/pcb_collab_sync.h>
#include <collab/pcb_collab_tool.h>
#include <pcb_painter.h>
#include <view/view.h>
#include <wx/busyinfo.h>
#include <wx/utils.h>

#include <board.h>
#include <board_commit.h>
#include <board_design_settings.h>
#include <confirm.h>
#include <dialog_shim.h>
#include <footprint.h>
#include <netinfo.h>
#include <pcb_edit_frame.h>
#include <pcb_track.h>
#include <project/net_settings.h>
#include <tool/tool_manager.h>
#include <tools/pcb_actions.h>
#include <collectors.h>
#include <tools/pcb_picker_tool.h>
#include <tools/pcb_selection_tool.h>
#include <pcb_shape.h>
#include <zone.h>

#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/listbox.h>
#include <wx/listctrl.h>
#include <wx/radiobox.h>
#include <wx/sizer.h>
#include <wx/spinctrl.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>


namespace
{

/// The dialog's last settings, for the next time it opens (the web keeps them under bga-rings, bga-vip, ...).
struct BGA_SAVED
{
    int    rings = 1;
    bool   viaInPad = false;
    double viaSize = 0, viaDrill = 0;
};

BGA_SAVED g_bgaSaved;


/**
 * Route > Fanout BGA... (pcbdialogs/bga-fanout.ts): the footprint (the selected one, else the first grid array), the
 * rings left to escape on the surface, via in pad and the via size; the plan is shown as it changes (vias and the
 * balls left out with why) and Fanout commits its tracks and vias as one step.
 */
class DIALOG_BGA_FANOUT : public DIALOG_SHIM
{
public:
    DIALOG_BGA_FANOUT( PCB_EDIT_FRAME* aFrame, const std::vector<const FOOTPRINT*>& aBgas, int aFirst ) :
            DIALOG_SHIM( aFrame, wxID_ANY, _( "Fanout BGA" ), wxDefaultPosition, wxDefaultSize,
                         wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
            m_frame( aFrame ),
            m_bgas( aBgas )
    {
        wxBoxSizer* top = new wxBoxSizer( wxVERTICAL );
        wxStaticText* intro = new wxStaticText( this, wxID_ANY,
                _( "A dogbone per ball: a short 45° track to a via between four balls, pointing away from the "
                   "package centre. The outer rings escape on the surface; their supply and ground balls still get "
                   "a via." ) );
        intro->Wrap( FromDIP( 520 ) );
        top->Add( intro, 0, wxALL, 10 );

        wxFlexGridSizer* form = new wxFlexGridSizer( 3, 6, 8 );
        form->AddGrowableCol( 1 );

        m_part = new wxChoice( this, wxID_ANY );
        ANALYSIS::BGA_GRID g;

        for( const FOOTPRINT* fp : m_bgas )
        {
            ANALYSIS::BgaGrid( fp, g );
            m_part->Append( wxString::Format( wxS( "%s  (%d x %d, %s mm pitch)" ), fp->GetReference(), g.cols, g.rows,
                                              wxString::FromCDouble( g.pitchX ) ) );
        }

        m_part->SetSelection( std::max( 0, aFirst ) );

        const BOARD_DESIGN_SETTINGS& bds = aFrame->GetBoard()->GetDesignSettings();
        NETCLASS* dflt = bds.m_NetSettings->GetDefaultNetclass().get();
        double    vs = g_bgaSaved.viaSize > 0 ? g_bgaSaved.viaSize : dflt->GetViaDiameter() / 1e6;
        double    vd = g_bgaSaved.viaDrill > 0 ? g_bgaSaved.viaDrill : dflt->GetViaDrill() / 1e6;

        m_rings = new wxSpinCtrl( this, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize, wxSP_ARROW_KEYS, 0, 6,
                                  g_bgaSaved.rings );
        m_viaSize = new wxTextCtrl( this, wxID_ANY, wxString::FromCDouble( vs ) );
        m_viaDrill = new wxTextCtrl( this, wxID_ANY, wxString::FromCDouble( vd ) );

        auto row = [&]( const wxString& aLabel, wxWindow* aCtrl, const wxString& aUnit )
        {
            form->Add( new wxStaticText( this, wxID_ANY, aLabel ), 0, wxALIGN_CENTER_VERTICAL );
            form->Add( aCtrl, 1, wxEXPAND );
            form->Add( new wxStaticText( this, wxID_ANY, aUnit ), 0, wxALIGN_CENTER_VERTICAL );
        };

        row( _( "Footprint:" ), m_part, wxEmptyString );
        row( _( "Rings left for surface escape:" ), m_rings, wxEmptyString );
        row( _( "Via diameter:" ), m_viaSize, _( "mm" ) );
        row( _( "Via hole:" ), m_viaDrill, _( "mm" ) );
        top->Add( form, 0, wxEXPAND | wxLEFT | wxRIGHT, 10 );

        m_inPad = new wxCheckBox( this, wxID_ANY, _( "Via in pad where no via fits between the balls" ) );
        m_inPad->SetValue( g_bgaSaved.viaInPad );
        top->Add( m_inPad, 0, wxALL, 10 );

        m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
        top->Add( m_summary, 0, wxEXPAND | wxLEFT | wxRIGHT, 10 );

        m_list = new wxListBox( this, wxID_ANY, wxDefaultPosition, FromDIP( wxSize( 520, 200 ) ) );
        top->Add( m_list, 1, wxEXPAND | wxALL, 10 );

        m_note = new wxStaticText( this, wxID_ANY, wxEmptyString );
        top->Add( m_note, 0, wxEXPAND | wxLEFT | wxRIGHT, 10 );

        wxStdDialogButtonSizer* buttons = new wxStdDialogButtonSizer();
        wxButton*               ok = new wxButton( this, wxID_OK, _( "Fanout" ) );
        buttons->AddButton( ok );
        buttons->AddButton( new wxButton( this, wxID_CANCEL ) );
        buttons->Realize();
        top->Add( buttons, 0, wxEXPAND | wxALL, 10 );

        SetSizerAndFit( top );
        SetupStandardButtons( { { wxID_OK, _( "Fanout" ) } } );

        auto refresh = [this]( wxCommandEvent& ) { preview(); };
        m_part->Bind( wxEVT_CHOICE, refresh );
        m_rings->Bind( wxEVT_SPINCTRL, [this]( wxSpinEvent& ) { preview(); } );
        m_inPad->Bind( wxEVT_CHECKBOX, refresh );
        m_viaSize->Bind( wxEVT_TEXT, refresh );
        m_viaDrill->Bind( wxEVT_TEXT, refresh );

        preview();
        finishDialogSettings();
    }

    const ANALYSIS::BGA_PLAN& Plan() const { return m_plan; }

    bool TransferDataFromWindow() override
    {
        g_bgaSaved.rings = m_rings->GetValue();
        g_bgaSaved.viaInPad = m_inPad->GetValue();
        g_bgaSaved.viaSize = num( m_viaSize );
        g_bgaSaved.viaDrill = num( m_viaDrill );
        return true;
    }

private:
    static double num( wxTextCtrl* aCtrl )
    {
        double v = 0;
        return aCtrl->GetValue().ToCDouble( &v ) && v > 0 ? v : 0;
    }

    void preview()
    {
        int idx = m_part->GetSelection();

        if( idx < 0 || idx >= (int) m_bgas.size() )
            return;

        ANALYSIS::BGA_OPTIONS o;
        o.skipRings = m_rings->GetValue();
        o.viaInPad = m_inPad->GetValue();
        o.viaSize = num( m_viaSize );
        o.viaDrill = num( m_viaDrill );
        m_plan = ANALYSIS::BgaFanout( m_frame->GetBoard(), m_bgas[idx], o );

        size_t sk = m_plan.skipped.size();
        wxString text = wxString::Format( _( "%s: %d via(s)" ), wxString::FromUTF8( m_plan.ref ), m_plan.vias );

        if( m_plan.inPad )
            text << wxString::Format( _( " (%d in pad)" ), m_plan.inPad );

        text << wxString::Format( _( ", %d ball(s) left out." ), (int) sk );
        m_summary->SetLabel( text );

        m_list->Clear();

        if( sk == 0 )
        {
            m_list->Append( _( "Every ball with a net gets a via." ) );
        }
        else
        {
            for( size_t i = 0; i < sk && i < 300; ++i )
            {
                m_list->Append( wxString::FromUTF8( m_plan.ref + "." + m_plan.skipped[i].first + ": "
                                                    + m_plan.skipped[i].second ) );
            }
        }

        m_note->SetLabel( wxString::FromUTF8( m_plan.note ) );
        m_note->Wrap( FromDIP( 520 ) );

        // the footprint the plan is for, as the web outlines it
        TOOL_MANAGER* mgr = m_frame->GetToolManager();
        mgr->RunAction( ACTIONS::selectionClear );
        mgr->RunAction<EDA_ITEM*>( ACTIONS::selectItem, const_cast<FOOTPRINT*>( m_bgas[idx] ) );
        Layout();
    }

    PCB_EDIT_FRAME*                     m_frame;
    std::vector<const FOOTPRINT*>       m_bgas;
    ANALYSIS::BGA_PLAN                  m_plan;
    wxChoice*                           m_part;
    wxSpinCtrl*                         m_rings;
    wxTextCtrl*                         m_viaSize;
    wxTextCtrl*                         m_viaDrill;
    wxCheckBox*                         m_inPad;
    wxStaticText*                       m_summary;
    wxListBox*                          m_list;
    wxStaticText*                       m_note;
};


/// Retrace's last choices.
struct RETRACE_SAVED
{
    int  scope = -1;
    bool widths = true, gaps = true;
};

RETRACE_SAVED g_retraceSaved;


/**
 * Route > Retrace Selected... (pcbdialogs/retrace.ts): fit the selected tracks (or their nets, or every track) to the
 * rules as they stand now, keeping their paths.  Each width and pair gap that changes is listed, and each change left
 * out because it would break a clearance; Retrace applies the lot as one step.
 */
class DIALOG_RETRACE : public DIALOG_SHIM
{
public:
    DIALOG_RETRACE( PCB_EDIT_FRAME* aFrame, std::vector<std::string> aSelected, std::vector<std::string> aSelectedNets ) :
            DIALOG_SHIM( aFrame, wxID_ANY, _( "Retrace" ), wxDefaultPosition, wxDefaultSize,
                         wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
            m_frame( aFrame ),
            m_sel( std::move( aSelected ) ),
            m_selNets( std::move( aSelectedNets ) )
    {
        wxBoxSizer* top = new wxBoxSizer( wxVERTICAL );
        wxStaticText* intro = new wxStaticText( this, wxID_ANY,
                _( "Fit routed copper to the rules as they stand now, without re-routing it. Each track keeps its "
                   "path. A change that would come closer than the clearance to another net is left out." ) );
        intro->Wrap( FromDIP( 700 ) );
        top->Add( intro, 0, wxALL, 10 );

        wxBoxSizer* opts = new wxBoxSizer( wxHORIZONTAL );
        wxString    choices[] = { _( "Selected tracks" ), _( "The selected tracks' nets" ), _( "Every track on the board" ) };
        m_scope = new wxRadioBox( this, wxID_ANY, _( "Scope" ), wxDefaultPosition, wxDefaultSize, 3, choices, 1 );
        int scope = g_retraceSaved.scope >= 0 ? g_retraceSaved.scope : ( m_sel.empty() ? 2 : 0 );

        if( m_sel.empty() )
        {
            m_scope->Enable( 0, false );
            m_scope->Enable( 1, false );
            scope = 2;
        }

        m_scope->SetSelection( scope );
        opts->Add( m_scope, 0, wxRIGHT, 16 );

        wxBoxSizer* checks = new wxBoxSizer( wxVERTICAL );
        m_widths = new wxCheckBox( this, wxID_ANY, _( "Track widths (custom rules, else the net class; pairs take the pair width)" ) );
        m_gaps = new wxCheckBox( this, wxID_ANY, _( "Differential pair gaps (coupled runs move apart or together)" ) );
        m_widths->SetValue( g_retraceSaved.widths );
        m_gaps->SetValue( g_retraceSaved.gaps );
        checks->Add( m_widths, 0, wxBOTTOM, 6 );
        checks->Add( m_gaps, 0 );
        opts->Add( checks, 1 );
        top->Add( opts, 0, wxEXPAND | wxLEFT | wxRIGHT, 10 );

        m_list = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, FromDIP( wxSize( 720, 300 ) ), wxLC_REPORT | wxLC_SINGLE_SEL );
        m_list->AppendColumn( _( "Change" ), wxLIST_FORMAT_LEFT, FromDIP( 80 ) );
        m_list->AppendColumn( _( "Net" ), wxLIST_FORMAT_LEFT, FromDIP( 200 ) );
        m_list->AppendColumn( _( "Layer" ), wxLIST_FORMAT_LEFT, FromDIP( 80 ) );
        m_list->AppendColumn( _( "Now" ), wxLIST_FORMAT_RIGHT, FromDIP( 90 ) );
        m_list->AppendColumn( _( "Rule" ), wxLIST_FORMAT_LEFT, FromDIP( 250 ) );
        top->Add( m_list, 1, wxEXPAND | wxALL, 10 );

        m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
        top->Add( m_summary, 0, wxEXPAND | wxLEFT | wxRIGHT, 10 );

        wxStdDialogButtonSizer* buttons = new wxStdDialogButtonSizer();
        buttons->AddButton( new wxButton( this, wxID_OK, _( "Retrace" ) ) );
        buttons->AddButton( new wxButton( this, wxID_CANCEL ) );
        buttons->Realize();
        top->Add( buttons, 0, wxEXPAND | wxALL, 10 );
        SetSizerAndFit( top );
        SetupStandardButtons( { { wxID_OK, _( "Retrace" ) } } );

        m_scope->Bind( wxEVT_RADIOBOX, [this]( wxCommandEvent& ) { preview(); } );
        m_widths->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { preview(); } );
        m_gaps->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { preview(); } );
        m_list->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& e ) { focus( e.GetIndex() ); } );

        preview();
        finishDialogSettings();
    }

    const ANALYSIS::RETRACE_PLAN& Plan() const { return m_plan; }

    bool TransferDataFromWindow() override
    {
        g_retraceSaved.scope = m_scope->GetSelection();
        g_retraceSaved.widths = m_widths->GetValue();
        g_retraceSaved.gaps = m_gaps->GetValue();
        return true;
    }

private:
    static wxString mmText( double v ) { return wxString::Format( wxS( "%.3f mm" ), std::round( v * 1000 ) / 1000 ); }

    void preview()
    {
        ANALYSIS::RETRACE_OPTIONS o;
        int scope = m_scope->GetSelection();

        if( scope == 0 )
            o.ids = m_sel;
        else if( scope == 1 )
            o.nets = m_selNets;

        o.widths = m_widths->GetValue();
        o.gaps = m_gaps->GetValue();
        m_plan = ANALYSIS::Retrace( m_frame->GetBoard(), o );

        m_list->DeleteAllItems();
        m_ids.clear();
        long row = 0;

        for( const ANALYSIS::RETRACE_ROW& r : m_plan.rows )
        {
            m_list->InsertItem( row, r.what == "width" ? _( "Width" ) : _( "Pair gap" ) );
            m_list->SetItem( row, 1, wxString::FromUTF8( r.net ) );
            m_list->SetItem( row, 2, m_frame->GetBoard()->GetLayerName( m_frame->GetBoard()->GetLayerID( wxString::FromUTF8( r.layer ) ) ) );
            m_list->SetItem( row, 3, mmText( r.from ) );
            m_list->SetItem( row, 4, wxS( "\u2192 " ) + mmText( r.to ) );
            m_ids.push_back( r.id );
            row++;
        }

        for( const ANALYSIS::RETRACE_SKIP& r : m_plan.skipped )
        {
            m_list->InsertItem( row, r.what == "width" ? _( "Width" ) : _( "Pair gap" ) );
            m_list->SetItem( row, 1, wxString::FromUTF8( r.net ) );
            m_list->SetItem( row, 2, m_frame->GetBoard()->GetLayerName( m_frame->GetBoard()->GetLayerID( wxString::FromUTF8( r.layer ) ) ) );
            m_list->SetItem( row, 4, _( "kept: " ) + wxString::FromUTF8( r.reason ) );
            m_list->SetItemTextColour( row, wxColour( 200, 120, 0 ) );
            m_ids.push_back( r.id );
            row++;
        }

        int nw = 0, ng = 0;

        for( const ANALYSIS::RETRACE_ROW& r : m_plan.rows )
            ( r.what == "width" ? nw : ng )++;

        wxString text = wxString::Format( _( "%d track(s) checked: %d width(s) and %d pair gap(s) change" ), m_plan.tracks, nw, ng );

        if( !m_plan.skipped.empty() )
            text << wxString::Format( _( ", %d kept because the change would break a clearance" ), (int) m_plan.skipped.size() );

        if( m_plan.rows.empty() && m_plan.skipped.empty() )
            text = _( "Every track already matches the rules." );

        m_summary->SetLabel( text + wxS( "." ) );
        Layout();
    }

    void focus( long aRow )
    {
        if( aRow < 0 || aRow >= (long) m_ids.size() )
            return;

        BOARD_ITEM* it = m_frame->GetBoard()->ResolveItem( KIID( wxString::FromUTF8( m_ids[aRow] ) ), true );

        if( !it )
            return;

        TOOL_MANAGER* mgr = m_frame->GetToolManager();
        mgr->RunAction( ACTIONS::selectionClear );
        mgr->RunAction<EDA_ITEM*>( ACTIONS::selectItem, it );
        m_frame->FocusOnLocation( it->GetBoundingBox().Centre() );
    }

    PCB_EDIT_FRAME*            m_frame;
    std::vector<std::string>   m_sel, m_selNets, m_ids;
    ANALYSIS::RETRACE_PLAN     m_plan;
    wxRadioBox*                m_scope;
    wxCheckBox*                m_widths;
    wxCheckBox*                m_gaps;
    wxListCtrl*                m_list;
    wxStaticText*              m_summary;
};

} // namespace


int ROUTE_PLANS_TOOL::Autoroute( const TOOL_EVENT& aEvent )
{
    ANALYSIS::RunAutoroute( getEditFrame<PCB_EDIT_FRAME>() );
    return 0;
}


int ROUTE_PLANS_TOOL::FanoutBga( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME* frame = getEditFrame<PCB_EDIT_FRAME>();
    BOARD*          board = frame->GetBoard();
    std::vector<const FOOTPRINT*> bgas = ANALYSIS::BgaFootprints( board );

    if( bgas.empty() )
    {
        DisplayInfoMessage( frame, _( "There is no grid-array footprint on this board." ) );
        return 0;
    }

    // the selected grid array, else the first
    int first = 0;

    for( EDA_ITEM* it : m_toolMgr->GetTool<PCB_SELECTION_TOOL>()->GetSelection() )
    {
        auto f = std::find( bgas.begin(), bgas.end(), dynamic_cast<const FOOTPRINT*>( it ) );

        if( f != bgas.end() )
        {
            first = (int) ( f - bgas.begin() );
            break;
        }
    }

    DIALOG_BGA_FANOUT dlg( frame, bgas, first );

    if( dlg.ShowModal() != wxID_OK )
        return 0;

    const ANALYSIS::BGA_PLAN& plan = dlg.Plan();

    if( plan.items.empty() )
        return 0;

    BOARD_COMMIT commit( frame );
    auto nm = []( double aMm ) { return KiROUND( aMm * 1e6 ); };

    for( const ANALYSIS::BGA_ITEM& it : plan.items )
    {
        NETINFO_ITEM* net = board->FindNet( wxString::FromUTF8( it.net ) );

        if( it.via )
        {
            PCB_VIA* via = new PCB_VIA( board );
            via->SetPosition( VECTOR2I( nm( it.x1 ), nm( it.y1 ) ) );
            via->SetViaType( VIATYPE::THROUGH );
            via->SetLayerPair( F_Cu, B_Cu );
            via->SetWidth( PADSTACK::ALL_LAYERS, nm( it.size ) );
            via->SetDrill( nm( it.drill ) );

            if( net )
                via->SetNet( net );

            commit.Add( via );
        }
        else
        {
            PCB_TRACK* track = new PCB_TRACK( board );
            track->SetStart( VECTOR2I( nm( it.x1 ), nm( it.y1 ) ) );
            track->SetEnd( VECTOR2I( nm( it.x2 ), nm( it.y2 ) ) );
            track->SetWidth( nm( it.width ) );
            track->SetLayer( board->GetLayerID( wxString::FromUTF8( it.layer ) ) );

            if( net )
                track->SetNet( net );

            commit.Add( track );
        }
    }

    commit.Push( _( "Fanout BGA" ) );
    return 0;
}


int ROUTE_PLANS_TOOL::RetraceSelected( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME* frame = getEditFrame<PCB_EDIT_FRAME>();
    BOARD*          board = frame->GetBoard();
    std::vector<std::string> sel, nets;

    for( EDA_ITEM* it : m_toolMgr->GetTool<PCB_SELECTION_TOOL>()->GetSelection() )
    {
        if( it->Type() != PCB_TRACE_T && it->Type() != PCB_ARC_T )
            continue;

        PCB_TRACK* t = static_cast<PCB_TRACK*>( it );
        sel.push_back( std::string( t->m_Uuid.AsString().ToUTF8() ) );
        std::string net( t->GetNetname().ToUTF8() );

        if( t->GetNetCode() > 0 && std::find( nets.begin(), nets.end(), net ) == nets.end() )
            nets.push_back( net );
    }

    DIALOG_RETRACE dlg( frame, sel, nets );

    if( dlg.ShowModal() != wxID_OK )
        return 0;

    const ANALYSIS::RETRACE_PLAN& plan = dlg.Plan();

    if( plan.changed.empty() && plan.added.empty() )
        return 0;

    BOARD_COMMIT commit( frame );
    auto nm = []( double aMm ) { return KiROUND( aMm * 1e6 ); };

    for( const ANALYSIS::RETRACE_ITEM& c : plan.changed )
    {
        PCB_TRACK* t = dynamic_cast<PCB_TRACK*>( board->ResolveItem( KIID( wxString::FromUTF8( c.id ) ), true ) );

        if( !t )
            continue;

        commit.Modify( t );

        if( !c.arc )
        {
            t->SetStart( VECTOR2I( nm( c.x1 ), nm( c.y1 ) ) );
            t->SetEnd( VECTOR2I( nm( c.x2 ), nm( c.y2 ) ) );
        }

        t->SetWidth( nm( c.width ) );
    }

    for( const ANALYSIS::RETRACE_ITEM& n : plan.added )
    {
        PCB_TRACK* t = new PCB_TRACK( board );
        t->SetStart( VECTOR2I( nm( n.x1 ), nm( n.y1 ) ) );
        t->SetEnd( VECTOR2I( nm( n.x2 ), nm( n.y2 ) ) );
        t->SetWidth( nm( n.width ) );
        t->SetLayer( board->GetLayerID( wxString::FromUTF8( n.layer ) ) );

        if( NETINFO_ITEM* net = board->FindNet( wxString::FromUTF8( n.net ) ) )
            t->SetNet( net );

        commit.Add( t );
    }

    commit.Push( wxString::FromUTF8( plan.label ) );
    return 0;
}


/// assign-net.ts takesNet: tracks, arcs, vias, zones that are not rule areas and shapes on a copper layer.
static bool takesNet( const EDA_ITEM* aItem )
{
    switch( aItem->Type() )
    {
    case PCB_TRACE_T:
    case PCB_ARC_T:
    case PCB_VIA_T: return true;
    case PCB_ZONE_T: return !static_cast<const ZONE*>( aItem )->GetIsRuleArea();
    case PCB_SHAPE_T: return IsCopperLayer( static_cast<const PCB_SHAPE*>( aItem )->GetLayer() );
    default: return false;
    }
}


int ROUTE_PLANS_TOOL::AssignNetTool( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*     frame = getEditFrame<PCB_EDIT_FRAME>();
    BOARD*              board = frame->GetBoard();
    PCB_SELECTION_TOOL* selTool = m_toolMgr->GetTool<PCB_SELECTION_TOOL>();
    PCB_PICKER_TOOL*    picker = m_toolMgr->GetTool<PCB_PICKER_TOOL>();

    // the net the selection agrees on (a selected pad, track, via or zone), else the next click's
    int agreed = 0;

    for( EDA_ITEM* it : selTool->GetSelection() )
    {
        BOARD_CONNECTED_ITEM* c = dynamic_cast<BOARD_CONNECTED_ITEM*>( it );

        if( !c || it->Type() == PCB_FOOTPRINT_T || c->GetNetCode() <= 0 )
            continue;

        if( agreed && agreed != c->GetNetCode() )
        {
            agreed = 0;
            break;
        }

        agreed = c->GetNetCode();
    }

    std::shared_ptr<int> net = std::make_shared<int>( agreed );

    auto prompt = [frame, board, net]()
    {
        if( *net > 0 )
        {
            NETINFO_ITEM* ni = board->FindNet( *net );
            frame->DisplayToolMsg( wxString::Format( _( "Click tracks, vias, zones or copper shapes to put them on %s (Esc to stop)" ),
                                                     ni ? ni->GetNetname() : wxString() ) );
        }
        else
        {
            frame->DisplayToolMsg( _( "Click a pad, track, via or zone to take its net" ) );
        }
    };

    Activate();
    picker->SetCursor( KICURSOR::BULLSEYE );
    picker->SetSnapping( false );
    picker->ClearHandlers();

    picker->SetClickHandler(
            [this, frame, board, selTool, net, prompt]( const VECTOR2D& aPt ) -> bool
            {
                m_toolMgr->RunAction( ACTIONS::selectionClear );
                m_toolMgr->RunAction<CLIENT_SELECTION_FILTER>( ACTIONS::selectionCursor,
                        []( const VECTOR2I&, GENERAL_COLLECTOR& aItems, PCB_SELECTION_TOOL* )
                        {
                            for( int i = aItems.GetCount() - 1; i >= 0; --i )
                            {
                                if( !dynamic_cast<BOARD_CONNECTED_ITEM*>( aItems[i] ) )
                                    aItems.Remove( i );
                            }
                        } );

                std::vector<EDA_ITEM*> hit( selTool->GetSelection().begin(), selTool->GetSelection().end() );
                m_toolMgr->RunAction( ACTIONS::selectionClear );

                if( *net <= 0 )
                {
                    for( EDA_ITEM* it : hit )
                    {
                        BOARD_CONNECTED_ITEM* c = static_cast<BOARD_CONNECTED_ITEM*>( it );

                        if( c->GetNetCode() > 0 )
                        {
                            *net = c->GetNetCode();
                            break;
                        }
                    }

                    if( *net <= 0 )
                        frame->ShowInfoBarMsg( _( "Nothing with a net there" ) );

                    prompt();
                    return true;
                }

                NETINFO_ITEM* ni = board->FindNet( *net );
                BOARD_COMMIT  commit( frame );
                bool          any = false, onIt = false;

                for( EDA_ITEM* it : hit )
                {
                    BOARD_CONNECTED_ITEM* c = static_cast<BOARD_CONNECTED_ITEM*>( it );

                    if( !takesNet( it ) )
                        continue;

                    if( c->GetNetCode() == *net )
                    {
                        onIt = true;
                        continue;
                    }

                    commit.Modify( c );
                    c->SetNetCode( *net );
                    any = true;
                }

                if( any )
                    commit.Push( wxString::Format( _( "Assign Net %s" ), ni ? ni->GetNetname() : wxString() ) );
                else if( !hit.empty() )
                    frame->ShowInfoBarMsg( onIt ? wxString::Format( _( "Already on %s" ), ni ? ni->GetNetname() : wxString() )
                                                : _( "Only tracks, vias, zones and copper shapes take a net here" ) );

                return true;
            } );

    picker->SetFinalizeHandler( [frame]( int ) { frame->DisplayToolMsg( wxEmptyString ); } );
    prompt();
    m_toolMgr->RunAction( ACTIONS::pickerTool, &aEvent );
    return 0;
}


std::string ANALYSIS::CM::g_tuneReport;


int ROUTE_PLANS_TOOL::TuneMatchGroup( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME* frame = getEditFrame<PCB_EDIT_FRAME>();
    std::string     group;

    std::swap( group, ANALYSIS::CM::g_tuneGroupRequest );
    ANALYSIS::CM::g_tuneReport.clear();

    // From the menu: the group is picked on the Constraint Manager's Match Groups page (Tune Group), as on the web
    if( group.empty() )
    {
        DIALOG_CONSTRAINT_MANAGER::Open( frame, true );
        return 0;
    }

    BOARD*         board = frame->GetBoard();
    nlohmann::json request = { { "kind", "tune_group" }, { "group", group }, { "dru", ANALYSIS::ReadRulesFile( frame ) } };
    nlohmann::json res;

    {
        wxBusyCursor busy;
        res = ANALYSIS::TuneGroupJson( board, request );
    }

    if( res.contains( "error" ) )
    {
        ANALYSIS::CM::g_tuneReport = res["error"].get<std::string>();
        DisplayErrorMessage( frame, wxString::FromUTF8( ANALYSIS::CM::g_tuneReport ) );
        return 0;
    }

    const nlohmann::json& changes = res["changes"];

    if( !changes.empty() )
    {
        // One undo step, sent to the others in a live session like any edit made by hand
        PCB_COLLAB_TOOL* collab = m_toolMgr->GetTool<PCB_COLLAB_TOOL>();
        PCB_COLLAB_SYNC* sync = collab ? collab->GetSync() : nullptr;

        if( !sync || !sync->ApplyLocalChanges( changes, _( "Tune Match Group" ) ) )
        {
            KIGFX::PCB_VIEW* view = static_cast<KIGFX::PCB_VIEW*>( frame->GetCanvas()->GetView() );
            PCB_COLLAB::ApplyRemoteOp( board, changes, {}, m_toolMgr, view, {}, _( "Tune Match Group" ) );
            frame->GetCanvas()->Refresh();
        }
    }

    // the report the Constraint Manager shows under Tune Group (the web's tune report)
    std::string unit = res.value( "unit", std::string( "mm" ) );
    int         n = res.value( "patterns", 0 );
    std::string text = "Tune Group: " + std::to_string( n ) + " tuning pattern" + ( n == 1 ? "" : "s" )
                       + " added; target " + ANALYSIS::CM::FormatValue( res.value( "target", 0.0 ), unit ) + " (from "
                       + res.value( "targetFrom", std::string() ) + ").";
    std::string bad;

    for( const nlohmann::json& l : res["lines"] )
    {
        if( !l.value( "ok", true ) )
            bad += "\n" + l.value( "net", std::string() ) + ": " + l.value( "note", std::string() );
    }

    ANALYSIS::CM::g_tuneReport = text + ( bad.empty() ? " Every member is within the tolerance." : bad );
    frame->SetStatusText( wxString::FromUTF8( text ) );
    return 0;
}


void ROUTE_PLANS_TOOL::setTransitions()
{
    Go( &ROUTE_PLANS_TOOL::TuneMatchGroup, PCB_ACTIONS::tuneMatchGroup.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::Autoroute, PCB_ACTIONS::autoroute.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::FanoutBga, PCB_ACTIONS::fanoutBga.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::RetraceSelected, PCB_ACTIONS::retraceSelected.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::AssignNetTool, PCB_ACTIONS::assignNetTool.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::SketchRoute, PCB_ACTIONS::sketchRoute.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::RouteBus, PCB_ACTIONS::routeBus.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::SketchPlace, PCB_ACTIONS::sketchPlace.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::ActiveRoute, PCB_ACTIONS::activeRoute.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::ActiveRouteGuide, PCB_ACTIONS::activeRouteGuide.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::ActiveRouteSettings, PCB_ACTIONS::activeRouteSettings.MakeEvent() );
    Go( &ROUTE_PLANS_TOOL::RouteMultiple, PCB_ACTIONS::routeMultiple.MakeEvent() );
}
