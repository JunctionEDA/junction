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

#include "dialog_tools_menu.h"
#include "board_physics.h"   // Num
#include "printed.h"         // ToFixed

#include <algorithm>
#include <cmath>
#include <map>

#include <board.h>
#include <board_commit.h>
#include <footprint.h>
#include <pad.h>
#include <pcb_edit_frame.h>
#include <pcb_track.h>
#include <string_utils.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <tools/pcb_actions.h>
#include <tools/pcb_selection_tool.h>
#include <widgets/wx_infobar.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/checklst.h>
#include <wx/choice.h>
#include <wx/config.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/filename.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/sizer.h>
#include <wx/spinctrl.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>

using namespace ANALYSIS;

namespace
{

wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}

std::string plural( size_t n, const char* aWord )
{
    return std::to_string( n ) + " " + aWord + ( n == 1 ? "" : "s" );
}

double numberOf( wxTextCtrl* aCtrl, double aDefault )
{
    wxString t = aCtrl->GetValue();
    t.Replace( wxS( "," ), wxS( "." ) );
    double v = 0;
    return t.Strip( wxString::both ).ToCDouble( &v ) && v >= 0 ? v : aDefault;
}

void selectAndShow( PCB_EDIT_FRAME* aFrame, const std::vector<std::string>& aIds, double x, double y )
{
    EDA_ITEMS             items;
    std::set<std::string> seen;

    for( const std::string& id : aIds )
    {
        if( !seen.insert( id ).second )
            continue;

        if( BOARD_ITEM* it = aFrame->GetBoard()->ResolveItem( KIID( id ), true ) )
            items.push_back( it );
    }

    aFrame->GetToolManager()->RunAction( ACTIONS::selectionClear );

    if( !items.empty() )
        aFrame->GetToolManager()->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );

    aFrame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( x ), pcbIUScale.mmToIU( y ) ) );
}

std::vector<std::string> selectedFootprintIds( PCB_EDIT_FRAME* aFrame )
{
    std::vector<std::string> out;
    PCB_SELECTION_TOOL*      sel = aFrame->GetToolManager()->GetTool<PCB_SELECTION_TOOL>();

    if( !sel )
        return out;

    for( EDA_ITEM* it : sel->GetSelection() )
    {
        if( it->Type() == PCB_FOOTPRINT_T )
            out.push_back( it->m_Uuid.AsStdString() );
    }

    return out;
}

const wxString TP_RULES_KEY = wxS( "Junction/TestpointRules" );

} // namespace


// ---------------------------------------------------------------- Testpoint Manager

DIALOG_TESTPOINT_MANAGER::DIALOG_TESTPOINT_MANAGER( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Testpoint Manager" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    TESTPOINT_RULES R;
    wxString        saved;

    if( wxConfigBase::Get() && wxConfigBase::Get()->Read( TP_RULES_KEY, &saved ) )
    {
        nlohmann::json j = nlohmann::json::parse( saved.ToStdString(), nullptr, false );

        if( j.is_object() )
            R = TestpointRules( j );
    }

    wxBoxSizer*   outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* intro = new wxStaticText( this, wxID_ANY,
            _( "A test point is a pad marked \"Test point pad\" (Pad Properties, Fabrication property), a TestPoint "
               "footprint, or a via left open in the solder mask on the probe side. Assign gives every net that has "
               "none its best point: a test pad, then a through-hole pad, then a via." ) );
    intro->Wrap( FromDIP( 880 ) );
    outer->Add( intro, 0, wxEXPAND | wxALL, 8 );

    wxBoxSizer* cols = new wxBoxSizer( wxHORIZONTAL );
    wxBoxSizer* left = new wxBoxSizer( wxVERTICAL );

    wxFlexGridSizer* form = new wxFlexGridSizer( 3, 4, 8 );
    auto             field = [&]( const wxString& aLabel, double aValue ) -> wxTextCtrl*
    {
        form->Add( new wxStaticText( this, wxID_ANY, aLabel ), 0, wxALIGN_CENTER_VERTICAL );
        wxTextCtrl* t = new wxTextCtrl( this, wxID_ANY, u8( Num( aValue, 4 ) ), wxDefaultPosition,
                                        wxSize( FromDIP( 80 ), -1 ), wxTE_PROCESS_ENTER );
        form->Add( t, 0, wxEXPAND );
        form->Add( new wxStaticText( this, wxID_ANY, _( "mm" ) ), 0, wxALIGN_CENTER_VERTICAL );
        t->Bind( wxEVT_TEXT_ENTER, [this]( wxCommandEvent& ) { refresh(); } );
        t->Bind( wxEVT_KILL_FOCUS, [this]( wxFocusEvent& e ) { refresh(); e.Skip(); } );
        return t;
    };

    form->Add( new wxStaticText( this, wxID_ANY, _( "Probe side:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_side = new wxChoice( this, wxID_ANY );
    m_side->Append( _( "Bottom (bed of nails)" ) );
    m_side->Append( _( "Top" ) );
    m_side->Append( _( "Both sides (flying probe)" ) );
    m_side->SetSelection( R.side == "top" ? 1 : R.side == "both" ? 2 : 0 );
    form->Add( m_side, 0, wxEXPAND );
    form->AddSpacer( 0 );
    m_minSize = field( _( "Smallest pad:" ), R.minSize );
    m_pitch = field( _( "Pitch:" ), R.minPitch );
    m_edge = field( _( "From board edge:" ), R.edgeClearance );
    m_part = field( _( "From other parts:" ), R.partClearance );
    left->Add( form, 0, wxBOTTOM, 8 );

    m_smd = new wxCheckBox( this, wxID_ANY, _( "Allow a part's own SMD pads" ) );
    m_smd->SetValue( R.componentPads );
    left->Add( m_smd, 0, wxBOTTOM, 4 );
    m_single = new wxCheckBox( this, wxID_ANY, _( "Skip nets with one pad" ) );
    m_single->SetValue( R.skipSinglePad );
    left->Add( m_single, 0, wxBOTTOM, 8 );

    wxBoxSizer* btns = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   assignBtn = new wxButton( this, wxID_ANY, _( "Assign Missing" ) );
    wxButton*   clearBtn = new wxButton( this, wxID_ANY, _( "Clear All" ) );
    wxButton*   exportBtn = new wxButton( this, wxID_ANY, _( "Export Report..." ) );
    btns->Add( assignBtn, 0, wxRIGHT, 4 );
    btns->Add( clearBtn, 0, wxRIGHT, 4 );
    btns->Add( exportBtn, 0 );
    left->Add( btns, 0 );
    cols->Add( left, 0, wxRIGHT, 12 );

    wxBoxSizer* right = new wxBoxSizer( wxVERTICAL );
    m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
    right->Add( m_summary, 0, wxEXPAND | wxBOTTOM, 6 );
    m_list = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 620 ), FromDIP( 360 ) ),
                             wxLC_REPORT | wxLC_SINGLE_SEL );
    m_list->InsertColumn( 0, _( "Net" ), wxLIST_FORMAT_LEFT, FromDIP( 130 ) );
    m_list->InsertColumn( 1, _( "Status" ), wxLIST_FORMAT_LEFT, FromDIP( 100 ) );
    m_list->InsertColumn( 2, _( "Test points" ), wxLIST_FORMAT_LEFT, FromDIP( 200 ) );
    m_list->InsertColumn( 3, _( "Notes" ), wxLIST_FORMAT_LEFT, FromDIP( 300 ) );
    right->Add( m_list, 1, wxEXPAND );
    cols->Add( right, 1, wxEXPAND );
    outer->Add( cols, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    wxStdDialogButtonSizer* std = new wxStdDialogButtonSizer();
    std->AddButton( new wxButton( this, wxID_CANCEL, _( "Close" ) ) );
    std->Realize();
    outer->Add( std, 0, wxEXPAND | wxALL, 8 );

    SetSizerAndFit( outer );
    Centre();

    bool ro = m_frame->GetBoard() == nullptr;
    assignBtn->Enable( !ro );
    clearBtn->Enable( !ro );

    m_side->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { refresh(); } );
    m_smd->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { refresh(); } );
    m_single->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { refresh(); } );
    assignBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { assign(); } );
    clearBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { clear(); } );
    exportBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { exportCsv(); } );
    m_list->Bind( wxEVT_LIST_ITEM_SELECTED,
                  [this]( wxListEvent& e )
                  {
                      long i = e.GetIndex();

                      if( i < 0 || i >= (long) m_report.nets.size() )
                          return;

                      const NET_TESTPOINTS&    n = m_report.nets[i];
                      std::vector<std::string> ids;
                      const PROBE_POINT*       first = !n.points.empty()       ? &n.points[0]
                                                       : !n.candidates.empty() ? &n.candidates[0]
                                                                               : nullptr;

                      for( const PROBE_POINT& p : n.points )
                          ids.push_back( p.id );

                      for( const PROBE_POINT& p : n.candidates )
                          ids.push_back( p.id );

                      if( first )
                          selectAndShow( m_frame, ids, first->x, first->y );
                  } );

    refresh();
}


DIALOG_TESTPOINT_MANAGER::~DIALOG_TESTPOINT_MANAGER()
{
    m_frame->GetToolManager()->RunAction( ACTIONS::selectionClear );
}


TESTPOINT_RULES DIALOG_TESTPOINT_MANAGER::rules() const
{
    TESTPOINT_RULES R;
    int             s = m_side->GetSelection();
    R.side = s == 1 ? "top" : s == 2 ? "both" : "bottom";
    R.minSize = numberOf( m_minSize, R.minSize );
    R.minPitch = numberOf( m_pitch, R.minPitch );
    R.edgeClearance = numberOf( m_edge, R.edgeClearance );
    R.partClearance = numberOf( m_part, R.partClearance );
    R.componentPads = m_smd->GetValue();
    R.skipSinglePad = m_single->GetValue();
    return R;
}


void DIALOG_TESTPOINT_MANAGER::refresh()
{
    TESTPOINT_RULES R = rules();

    if( wxConfigBase::Get() )
    {
        nlohmann::json j = { { "side", R.side },
                             { "minSize", R.minSize },
                             { "minPitch", R.minPitch },
                             { "edgeClearance", R.edgeClearance },
                             { "partClearance", R.partClearance },
                             { "componentPads", R.componentPads },
                             { "skipSinglePad", R.skipSinglePad } };
        wxConfigBase::Get()->Write( TP_RULES_KEY, u8( j.dump() ) );
    }

    m_report = TestpointReport( m_frame->GetBoard(), R );
    const TESTPOINT_REPORT& rep = m_report;
    m_summary->SetLabel( u8( plural( rep.total, "net" ) + ": " + std::to_string( rep.covered ) + " covered, "
                             + std::to_string( rep.missing ) + " without a test point, "
                             + std::to_string( rep.unreachable ) + " that nothing on the "
                             + ( R.side == "both" ? std::string( "board" ) : R.side ) + " can reach." ) );

    auto where = []( const PROBE_POINT& p )
    {
        return p.kind == "via" ? "via (" + Num( p.x, 3 ) + ", " + Num( p.y, 3 ) + ")" : p.ref + "." + p.pad;
    };

    m_list->Freeze();
    m_list->DeleteAllItems();

    for( size_t i = 0; i < rep.nets.size(); i++ )
    {
        const NET_TESTPOINTS& n = rep.nets[i];
        std::string           pts;

        for( const PROBE_POINT& p : n.points )
            pts += ( pts.empty() ? "" : ", " ) + where( p );

        if( pts.empty() )
        {
            pts = n.candidates.empty() ? std::string( "—" )
                                       : "— (" + plural( n.candidates.size(), "candidate" ) + ", best "
                                                 + where( n.candidates[0] ) + ")";
        }

        std::string notes;

        for( size_t k = 0; k < n.problems.size() && k < 2; k++ )
            notes += ( k ? "; " : "" ) + n.problems[k];

        long row = m_list->InsertItem( (long) i, u8( n.net ) );
        m_list->SetItem( row, 1, n.status == "covered"   ? _( "Covered" )
                                 : n.status == "missing" ? _( "No test point" )
                                                         : _( "Unreachable" ) );
        m_list->SetItem( row, 2, u8( pts ) );
        m_list->SetItem( row, 3, u8( notes ) );

        if( n.status == "missing" )
            m_list->SetItemTextColour( row, wxColour( 0xb3, 0x6b, 0x00 ) );
        else if( n.status == "unreachable" )
            m_list->SetItemTextColour( row, wxColour( 0xd1, 0x24, 0x2f ) );
    }

    // net names and point lists as wide as they need (never narrower than the heading); the notes take the rest
    for( int col : { 0, 2 } )
    {
        m_list->SetColumnWidth( col, wxLIST_AUTOSIZE_USEHEADER );
        int head = m_list->GetColumnWidth( col );
        m_list->SetColumnWidth( col, wxLIST_AUTOSIZE );
        m_list->SetColumnWidth( col, std::min( FromDIP( 320 ), std::max( head, m_list->GetColumnWidth( col ) ) ) );
    }

    int used = 0;

    for( int col = 0; col < 3; col++ )
        used += m_list->GetColumnWidth( col );

    m_list->SetColumnWidth( 3, std::max( FromDIP( 300 ), m_list->GetClientSize().x - used ) );
    m_list->Thaw();
}


void DIALOG_TESTPOINT_MANAGER::assign()
{
    BOARD*               board = m_frame->GetBoard();
    TESTPOINT_ASSIGNMENT r = AssignTestpoints( board, rules() );

    if( !r.picked.empty() )
    {
        BOARD_COMMIT commit( m_frame );

        for( const TESTPOINT_PICK& pk : r.picked )
        {
            BOARD_ITEM* item = pk.point.item;

            if( !item )
                continue;

            if( item->Type() == PCB_VIA_T )
            {
                PCB_VIA* via = static_cast<PCB_VIA*>( item );
                commit.Modify( via );

                if( pk.probeSide == "top" )
                    via->Padstack().FrontOuterLayers().has_solder_mask = false;
                else
                    via->Padstack().BackOuterLayers().has_solder_mask = false;
            }
            else if( item->Type() == PCB_PAD_T )
            {
                PAD* pad = static_cast<PAD*>( item );
                commit.Modify( pad->GetParentFootprint() );
                pad->SetProperty( PAD_PROP::TESTPOINT );
            }
        }

        commit.Push( u8( r.label ) );
    }

    refresh();

    std::string left;

    if( !r.left.empty() )
    {
        left = " " + plural( r.left.size(), "net" ) + ( r.left.size() == 1 ? " still has" : " still have" ) + " none: ";

        for( size_t i = 0; i < r.left.size() && i < 6; i++ )
            left += ( i ? "; " : "" ) + r.left[i].first + " (" + r.left[i].second + ")";

        left += r.left.size() > 6 ? "; …." : ".";
    }

    wxMessageBox( u8( plural( r.picked.size(), "test point" ) + " assigned." + left ), _( "Testpoint Manager" ),
                  wxOK | wxICON_INFORMATION, this );
}


void DIALOG_TESTPOINT_MANAGER::clear()
{
    BOARD*       board = m_frame->GetBoard();
    BOARD_COMMIT commit( m_frame );
    int          count = 0;

    for( FOOTPRINT* fp : board->Footprints() )
    {
        if( IsTestFootprint( fp ) )
            continue;

        bool touched = false;

        for( PAD* pad : fp->Pads() )
        {
            if( pad->GetProperty() != PAD_PROP::TESTPOINT )
                continue;

            if( !touched )
                commit.Modify( fp );

            touched = true;
            pad->SetProperty( PAD_PROP::NONE );
            count++;
        }
    }

    for( PCB_TRACK* t : board->Tracks() )
    {
        if( t->Type() != PCB_VIA_T )
            continue;

        PCB_VIA* via = static_cast<PCB_VIA*>( t );
        auto&    f = via->Padstack().FrontOuterLayers().has_solder_mask;
        auto&    b = via->Padstack().BackOuterLayers().has_solder_mask;

        if( !( f.has_value() && !*f ) && !( b.has_value() && !*b ) )
            continue;

        commit.Modify( via );
        f.reset();
        b.reset();
        count++;
    }

    if( count )
        commit.Push( u8( "Clear " + plural( count, "test point" ) ) );

    refresh();
}


void DIALOG_TESTPOINT_MANAGER::exportCsv()
{
    wxFileName fn( m_frame->GetBoard()->GetFileName() );
    fn.SetName( fn.GetName() + wxS( "-testpoints" ) );
    fn.SetExt( wxS( "csv" ) );

    wxFileDialog dlg( this, _( "Export Testpoint Report" ), fn.GetPath(), fn.GetFullName(),
                      _( "CSV files" ) + wxS( " (*.csv)|*.csv" ), wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    std::string text = TestpointCsv( m_report );
    wxFFile     f( dlg.GetPath(), wxS( "wb" ) );

    if( !f.IsOpened() || f.Write( text.data(), text.size() ) != text.size() )
        wxMessageBox( _( "The report could not be written." ), _( "Testpoint Manager" ), wxOK | wxICON_ERROR, this );
}


// ---------------------------------------------------------------- Optimize Pin and Gate Swaps

DIALOG_PIN_SWAPS::DIALOG_PIN_SWAPS( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Optimize Pin and Gate Swaps" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    BOARD* board = aFrame->GetBoard();

    struct ROW
    {
        std::string id, ref, what;
    };

    std::vector<ROW> rows;

    for( FOOTPRINT* fp : board->Footprints() )
    {
        std::vector<SWAP_GROUP> groups = SwapGroupsOf( fp );
        std::map<size_t, int>   sizes;

        for( const auto& u : fp->GetUnitInfo() )
            sizes[u.m_pins.size()]++;

        int gates = 0;

        for( const auto& [n, c] : sizes )
        {
            if( n > 0 && c > 1 )
                gates += c;
        }

        if( groups.empty() && !gates )
            continue;

        std::string what;

        if( !groups.empty() )
        {
            std::string list;

            for( const SWAP_GROUP& g : groups )
                list += ( list.empty() ? "" : ", " ) + g.name + ": " + std::to_string( g.pins.size() );

            what = plural( groups.size(), "swap group" ) + " (" + list + ")";
        }

        if( gates )
            what += ( what.empty() ? "" : " · " ) + std::to_string( gates ) + " swappable gates";

        rows.push_back( { fp->m_Uuid.AsStdString(), fp->GetReference().ToStdString(), what } );
    }

    std::sort( rows.begin(), rows.end(),
               []( const ROW& a, const ROW& b )
               { return StrNumCmp( wxString::FromUTF8( a.ref ), wxString::FromUTF8( b.ref ), CMP_T::IGNORE_CASE ) < 0; } );

    std::vector<std::string> picked;
    std::set<std::string>    sel;

    for( const std::string& id : selectedFootprintIds( aFrame ) )
    {
        for( const ROW& r : rows )
        {
            if( r.id == id )
                sel.insert( id );
        }
    }

    wxBoxSizer*   outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* intro = new wxStaticText( this, wxID_ANY,
            _( "Interchangeable pins and gates take the nets that keep each connection shortest, so the ratsnest "
               "stops crossing before you route. Only pads with nothing routed to them move." ) );
    intro->Wrap( FromDIP( 820 ) );
    outer->Add( intro, 0, wxEXPAND | wxALL, 8 );

    // problems in the parts' Swap Groups fields: a short scrolling box, so a board with many does not push the
    // parts and changes off the dialog
    std::vector<SWAP_PROBLEM> problems = SwapGroupProblems( board );

    if( !problems.empty() )
    {
        wxString text;

        for( const SWAP_PROBLEM& p : problems )
            text << ( text.IsEmpty() ? wxString() : wxString( "\n" ) ) << u8( p.message );

        int         lines = (int) std::min<size_t>( problems.size(), 4 );
        wxTextCtrl* w = new wxTextCtrl( this, wxID_ANY, text, wxDefaultPosition,
                                        wxSize( -1, GetCharHeight() * lines + FromDIP( 10 ) ),
                                        wxTE_MULTILINE | wxTE_READONLY | wxTE_DONTWRAP | wxBORDER_NONE );
        w->SetForegroundColour( wxColour( 0xb3, 0x6b, 0x00 ) );
        w->SetBackgroundColour( GetBackgroundColour() );
        outer->Add( w, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 8 );
    }

    wxBoxSizer* cols = new wxBoxSizer( wxHORIZONTAL );
    wxBoxSizer* left = new wxBoxSizer( wxVERTICAL );
    left->Add( new wxStaticText( this, wxID_ANY, _( "Parts" ) ), 0, wxBOTTOM, 4 );
    m_parts = new wxCheckListBox( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 330 ), FromDIP( 300 ) ) );

    for( const ROW& r : rows )
    {
        int i = m_parts->Append( u8( ( r.ref.empty() ? std::string( "?" ) : r.ref ) + "   " + r.what ) );
        m_parts->Check( i, sel.empty() || sel.count( r.id ) );
        m_ids.push_back( r.id );
    }

    left->Add( m_parts, 1, wxEXPAND | wxBOTTOM, 6 );

    if( rows.empty() )
    {
        wxStaticText* none = new wxStaticText( this, wxID_ANY,
                _( "No footprint can swap anything yet. Give a symbol a \"Swap Groups\" field (for example IO: "
                   "1-8, 11; ADC: A1-A4), run Update PCB from Schematic, and its pins in one group may trade nets. "
                   "Units of a multi-unit symbol with the same pin count swap as gates." ) );
        none->Wrap( FromDIP( 320 ) );
        left->Add( none, 0, wxBOTTOM, 6 );
    }

    m_pins = new wxCheckBox( this, wxID_ANY, _( "Swap pins within swap groups" ) );
    m_pins->SetValue( true );
    m_gates = new wxCheckBox( this, wxID_ANY, _( "Swap gates (units with the same pin count)" ) );
    m_gates->SetValue( true );
    left->Add( m_pins, 0, wxBOTTOM, 4 );
    left->Add( m_gates, 0 );
    cols->Add( left, 0, wxEXPAND | wxRIGHT, 12 );

    wxBoxSizer* right = new wxBoxSizer( wxVERTICAL );
    right->Add( new wxStaticText( this, wxID_ANY, _( "Changes" ) ), 0, wxBOTTOM, 4 );
    m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
    right->Add( m_summary, 0, wxEXPAND | wxBOTTOM, 4 );
    m_notes = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 460 ), FromDIP( 90 ) ),
                              wxLC_REPORT | wxLC_NO_HEADER | wxLC_SINGLE_SEL );
    m_notes->InsertColumn( 0, wxEmptyString, wxLIST_FORMAT_LEFT, FromDIP( 450 ) );
    right->Add( m_notes, 0, wxEXPAND | wxBOTTOM, 4 );
    m_moves = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 460 ), FromDIP( 200 ) ),
                              wxLC_REPORT | wxLC_SINGLE_SEL );
    m_moves->InsertColumn( 0, _( "Part" ), wxLIST_FORMAT_LEFT, FromDIP( 70 ) );
    m_moves->InsertColumn( 1, _( "Pad" ), wxLIST_FORMAT_LEFT, FromDIP( 60 ) );
    m_moves->InsertColumn( 2, _( "Net now" ), wxLIST_FORMAT_LEFT, FromDIP( 160 ) );
    m_moves->InsertColumn( 3, _( "New net" ), wxLIST_FORMAT_LEFT, FromDIP( 160 ) );
    right->Add( m_moves, 1, wxEXPAND );
    cols->Add( right, 1, wxEXPAND );
    outer->Add( cols, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    wxStdDialogButtonSizer* std = new wxStdDialogButtonSizer();
    std->AddButton( new wxButton( this, wxID_OK, _( "Apply Swaps" ) ) );
    std->AddButton( new wxButton( this, wxID_CANCEL ) );
    std->Realize();
    outer->Add( std, 0, wxEXPAND | wxALL, 8 );

    SetSizerAndFit( outer );
    Centre();

    m_parts->Bind( wxEVT_CHECKLISTBOX, [this]( wxCommandEvent& ) { preview(); } );
    m_pins->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { preview(); } );
    m_gates->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { preview(); } );
    m_moves->Bind( wxEVT_LIST_ITEM_SELECTED,
                   [this]( wxListEvent& e )
                   {
                       long i = e.GetIndex();

                       if( i < 0 || i >= (long) m_plan.moves.size() || !m_plan.moves[i].pad )
                           return;

                       PAD* pad = m_plan.moves[i].pad;
                       selectAndShow( m_frame, { pad->m_Uuid.AsStdString() }, pad->GetPosition().x / 1e6,
                                      pad->GetPosition().y / 1e6 );
                   } );

    preview();
}


void DIALOG_PIN_SWAPS::preview()
{
    SWAP_OPTIONS o;
    o.pins = m_pins->GetValue();
    o.gates = m_gates->GetValue();

    for( size_t i = 0; i < m_ids.size(); i++ )
    {
        if( m_parts->IsChecked( (unsigned) i ) )
            o.ids.push_back( m_ids[i] );
    }

    m_plan = SWAP_RESULT();

    if( !o.ids.empty() )
        m_plan = OptimizeSwaps( m_frame->GetBoard(), o );

    auto mm = []( double v ) { return ToFixed( std::round( v * 10 ) / 10, 1 ) + " mm"; };

    m_notes->DeleteAllItems();
    m_moves->DeleteAllItems();

    if( m_plan.moves.empty() )
    {
        m_summary->SetLabel( o.ids.empty() ? _( "Pick the parts to optimise." )
                                           : _( "Every connection is already as short as the swaps allow." ) );

        for( const SWAP_SUMMARY& s : m_plan.summary )
        {
            if( s.skipped.empty() )
                continue;

            std::string list;

            for( size_t k = 0; k < s.skipped.size() && k < 8; k++ )
                list += ( k ? ", " : "" ) + s.skipped[k];

            m_notes->InsertItem( m_notes->GetItemCount(),
                                 u8( s.ref + " " + s.group + ": " + plural( s.skipped.size(), "pin" )
                                     + " already routed, left as they are (" + list + ")" ) );
        }

        return;
    }

    m_summary->SetLabel( u8( plural( m_plan.moves.size(), "pad" ) + " change net. Connection length "
                             + mm( m_plan.before ) + " → " + mm( m_plan.after ) + "." ) );

    for( const SWAP_SUMMARY& s : m_plan.summary )
    {
        if( !s.moves && s.skipped.empty() )
            continue;

        std::string text = s.ref + " " + ( s.kind == "gates" ? std::string( "gates" ) : "group " + s.group ) + ": "
                           + mm( s.before ) + " → " + mm( s.after );

        if( !s.skipped.empty() )
        {
            std::string list;

            for( size_t k = 0; k < s.skipped.size() && k < 6; k++ )
                list += ( k ? ", " : "" ) + s.skipped[k];

            text += "; " + std::to_string( s.skipped.size() ) + " routed pin" + ( s.skipped.size() == 1 ? "" : "s" )
                    + " kept (" + list + ")";
        }

        m_notes->InsertItem( m_notes->GetItemCount(), u8( text ) );
    }

    for( size_t i = 0; i < m_plan.moves.size(); i++ )
    {
        const SWAP_MOVE& m = m_plan.moves[i];
        long             row = m_moves->InsertItem( (long) i, u8( m.ref ) );
        m_moves->SetItem( row, 1, u8( m.padNumber ) );
        m_moves->SetItem( row, 2, u8( m.from ) );
        m_moves->SetItem( row, 3, u8( "→ " + m.to ) );
    }
}


bool DIALOG_PIN_SWAPS::TransferDataFromWindow()
{
    if( m_plan.moves.empty() )
        return true;

    BOARD*       board = m_frame->GetBoard();
    BOARD_COMMIT commit( m_frame );
    std::set<FOOTPRINT*> touched;

    for( const SWAP_MOVE& m : m_plan.moves )
    {
        if( !m.pad )
            continue;

        FOOTPRINT* fp = m.pad->GetParentFootprint();

        if( fp && touched.insert( fp ).second )
            commit.Modify( fp );

        NETINFO_ITEM* net = board->FindNet( wxString::FromUTF8( m.to ) );
        m.pad->SetNet( net ? net : NETINFO_LIST::OrphanedItem() );
    }

    commit.Push( _( "Optimize Pin and Gate Swaps" ) );
    m_applied = (int) m_plan.moves.size();
    return true;
}


// ---------------------------------------------------------------- Auto Place Footprints

namespace ANALYSIS
{

int ApplyPlacements( PCB_EDIT_FRAME* aFrame, const std::vector<PLACEMENT>& aPlacements )
{
    BOARD*       board = aFrame->GetBoard();
    BOARD_COMMIT commit( aFrame );
    int          moved = 0;

    for( const PLACEMENT& pl : aPlacements )
    {
        FOOTPRINT* fp = nullptr;

        for( FOOTPRINT* f : board->Footprints() )
        {
            if( f->m_Uuid.AsStdString() == pl.id )
            {
                fp = f;
                break;
            }
        }

        if( !fp )
            continue;

        VECTOR2I to( pcbIUScale.mmToIU( pl.x ), pcbIUScale.mmToIU( pl.y ) );
        bool     back = fp->GetLayer() == B_Cu;
        bool     flip = ( pl.side == "back" ) != back;
        double   now = fp->GetOrientation().Normalize().AsDegrees();
        double   d = std::fmod( std::fmod( pl.rot - now, 360 ) + 360, 360 );
        bool     turn = d > 1e-9 && d < 360 - 1e-9;

        if( !flip && !turn && fp->GetPosition() == to )
            continue;

        commit.Modify( fp );

        if( flip )
            fp->Flip( fp->GetPosition(), FLIP_DIRECTION::LEFT_RIGHT );

        fp->SetOrientationDegrees( pl.rot );
        fp->SetPosition( to );
        moved++;
    }

    if( moved )
        commit.Push( _( "Auto Place Footprints" ) );

    return moved;
}


std::string PlaceSummaryText( int aMoved, const PLACE_RESULT& r )
{
    if( r.placements.empty() )
        return "Auto place: no footprints to place";

    std::string t = "Auto place: " + plural( aMoved, "footprint" ) + " moved in " + plural( r.groups.size(), "group" );
    t += ", " + ToFixed( r.score.ratsnest, 0 ) + " mm of connections left to route";
    int bad = r.score.overlaps + r.score.outside;

    if( bad )
        t += " — " + plural( bad, "footprint" ) + " could not be fitted cleanly";

    return t;
}

} // namespace ANALYSIS


DIALOG_AUTOPLACE::DIALOG_AUTOPLACE( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Auto Place Footprints" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE ),
        m_frame( aFrame )
{
    BOARD*                   board = aFrame->GetBoard();
    std::vector<std::string> sel = selectedFootprintIds( aFrame );

    for( FOOTPRINT* fp : board->Footprints() )
    {
        std::string ref = fp->GetReference().ToStdString();

        if( ref.empty() )
            continue;

        m_all.push_back( ref );

        if( std::find( sel.begin(), sel.end(), fp->m_Uuid.AsStdString() ) != sel.end() )
            m_selected.push_back( ref );
    }

    BOX4 outline;
    bool hasOutline = BoardOutlineBox( board, outline );

    wxBoxSizer*      outer = new wxBoxSizer( wxVERTICAL );
    wxFlexGridSizer* form = new wxFlexGridSizer( 2, 6, 8 );
    form->Add( new wxStaticText( this, wxID_ANY, _( "Place:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_scope = new wxChoice( this, wxID_ANY );
    m_scope->Append( wxString::Format( _( "All unlocked footprints (%d)" ), (int) m_all.size() ) );

    if( !m_selected.empty() )
        m_scope->Append( wxString::Format( _( "Selected footprints (%d)" ), (int) m_selected.size() ) );

    m_scope->SetSelection( m_selected.empty() ? 0 : 1 );
    form->Add( m_scope, 0, wxEXPAND );
    form->Add( new wxStaticText( this, wxID_ANY, _( "Spacing (mm):" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_spacing = new wxTextCtrl( this, wxID_ANY, wxS( "0.5" ) );
    form->Add( m_spacing, 0 );
    form->Add( new wxStaticText( this, wxID_ANY, _( "Candidates:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_candidates = new wxSpinCtrl( this, wxID_ANY, wxS( "1" ), wxDefaultPosition, wxDefaultSize, wxSP_ARROW_KEYS, 1, 8, 1 );
    form->Add( m_candidates, 0 );
    outer->Add( form, 0, wxEXPAND | wxALL, 8 );

    auto note = [&]( const wxString& aText )
    {
        wxStaticText* t = new wxStaticText( this, wxID_ANY, aText );
        t->Wrap( FromDIP( 440 ) );
        outer->Add( t, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 8 );
    };

    note( _( "Small parts are gathered around the larger part they connect to, each group is laid out as a tight "
             "block, and the blocks are then placed and rotated where their connections are shortest. Footprints "
             "that are not being placed, and parts nothing connects to such as mounting holes, stay where they are "
             "and are kept clear of." ) );
    note( _( "Candidates above 1 runs the placement that many ways (spacing and board fill changed), ranks the "
             "results by the length left to route, clashes and area, and lets you pick one." ) );
    note( hasOutline ? _( "Parts are kept inside the board outline. Tracks already attached to a footprint are not "
                          "moved with it." )
                     : _( "The board has no outline yet: parts are placed in an area sized for them, and you can "
                          "draw the outline around the result." ) );

    wxStdDialogButtonSizer* std = new wxStdDialogButtonSizer();
    std->AddButton( new wxButton( this, wxID_OK, _( "Place" ) ) );
    std->AddButton( new wxButton( this, wxID_CANCEL ) );
    std->Realize();
    outer->Add( std, 0, wxEXPAND | wxALL, 8 );

    SetSizerAndFit( outer );
    Centre();
}


bool DIALOG_AUTOPLACE::TransferDataFromWindow()
{
    PLACE_OPTIONS o;
    o.spacing = numberOf( m_spacing, 0.5 );

    if( m_scope->GetSelection() == 1 )
    {
        for( const std::string& ref : m_selected )
        {
            PLACE_SPEC s;
            s.ref = ref;
            o.footprints.push_back( s );
        }
    }

    int    n = std::max( 1, std::min( 8, m_candidates->GetValue() ) );
    BOARD* board = m_frame->GetBoard();

    wxBusyCursor busy;

    if( n > 1 )
    {
        std::vector<PLACE_CANDIDATE> list = PlaceCandidates( board, o, n );

        if( list.empty() )
        {
            wxMessageBox( _( "No candidate could be placed." ), _( "Auto Place Footprints" ), wxOK | wxICON_INFORMATION, this );
            return true;
        }

        // on the frame: this dialog is gone by the time the call runs, and a gone handler's calls are dropped
        m_frame->CallAfter(
                [frame = m_frame, list]()
                {
                    DIALOG_PLACE_CANDIDATES dlg( frame, list );
                    dlg.ShowModal();
                } );
        return true;
    }

    PLACE_RESULT r = Autoplace( board, o );
    int          moved = ApplyPlacements( m_frame, r.placements );
    m_frame->ShowInfoBarMsg( u8( PlaceSummaryText( moved, r ) ) );
    return true;
}


DIALOG_PLACE_CANDIDATES::DIALOG_PLACE_CANDIDATES( PCB_EDIT_FRAME* aFrame, std::vector<PLACE_CANDIDATE> aList ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Placement Candidates" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame ),
        m_list( std::move( aList ) )
{
    wxBoxSizer*   outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* intro = new wxStaticText( this, wxID_ANY,
            wxString::Format( _( "%d placements, best first. Cost is the ratsnest length plus 50 mm for each clash or "
                                 "part off the board and a little for the area." ),
                              (int) m_list.size() ) );
    intro->Wrap( FromDIP( 600 ) );
    outer->Add( intro, 0, wxEXPAND | wxALL, 8 );

    m_table = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 620 ), FromDIP( 220 ) ),
                              wxLC_REPORT | wxLC_SINGLE_SEL );
    const wxString heads[] = { _( "Rank" ), _( "Choice" ), _( "Cost" ), _( "Ratsnest (mm)" ), _( "Clashes" ),
                               _( "Outside" ), _( "Area (mm²)" ) };
    const int      widths[] = { 50, 200, 70, 100, 70, 70, 80 };

    for( int i = 0; i < 7; i++ )
        m_table->InsertColumn( i, heads[i], i == 1 ? wxLIST_FORMAT_LEFT : wxLIST_FORMAT_RIGHT, FromDIP( widths[i] ) );

    for( size_t i = 0; i < m_list.size(); i++ )
    {
        const PLACE_CANDIDATE& c = m_list[i];
        const PLACE_SCORE&     s = c.result.score;
        long                   row = m_table->InsertItem( (long) i, wxString::Format( wxS( "%d" ), c.rank ) );
        m_table->SetItem( row, 1, u8( c.choice ) );
        m_table->SetItem( row, 2, u8( ToFixed( c.cost, 1 ) ) );
        m_table->SetItem( row, 3, u8( ToFixed( s.ratsnest, 0 ) ) );
        m_table->SetItem( row, 4, wxString::Format( wxS( "%d" ), s.overlaps + s.courtyardClashes ) );
        m_table->SetItem( row, 5, wxString::Format( wxS( "%d" ), s.outside ) );
        m_table->SetItem( row, 6, u8( ToFixed( s.area, 0 ) ) );
    }

    if( !m_list.empty() )
        m_table->SetItemState( 0, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );

    outer->Add( m_table, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    wxStdDialogButtonSizer* std = new wxStdDialogButtonSizer();
    std->AddButton( new wxButton( this, wxID_OK, _( "Place" ) ) );
    std->AddButton( new wxButton( this, wxID_CANCEL ) );
    std->Realize();
    outer->Add( std, 0, wxEXPAND | wxALL, 8 );

    SetSizerAndFit( outer );
    Centre();
}


bool DIALOG_PLACE_CANDIDATES::TransferDataFromWindow()
{
    long pick = m_table->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED );

    if( pick < 0 || pick >= (long) m_list.size() )
        pick = 0;

    const PLACE_CANDIDATE& c = m_list[pick];
    int                    moved = ApplyPlacements( m_frame, c.result.placements );
    m_frame->ShowInfoBarMsg( u8( PlaceSummaryText( moved, c.result ) + " (candidate " + std::to_string( c.rank ) + ": "
                                 + c.choice + ")" ) );
    return true;
}
