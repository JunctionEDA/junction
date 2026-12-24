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


#include "dialog_inspect_checks.h"
#include "board_physics.h"
#include "dialog_inspect_more.h"

#include <algorithm>
#include <cmath>
#include <set>

#include <board.h>
#include <board_commit.h>
#include <board_design_settings.h>
#include <drc/drc_engine.h>
#include <footprint.h>
#include <kiid.h>
#include <netclass.h>
#include <pcb_edit_frame.h>
#include <pcb_draw_panel_gal.h>
#include <project.h>
#include <project/net_settings.h>
#include <project/project_file.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <gal/graphics_abstraction_layer.h>
#include <widgets/html_window.h>
#include <widgets/wx_grid.h>
#include <wildcards_and_files_ext.h>
#include <wx/settings.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/hyperlink.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/sizer.h>
#include <wx/statbox.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>

using namespace ANALYSIS;

namespace
{

KIGFX::COLOR4D findingColour( const std::string& aSeverity, double aAlpha )
{
    // the web editor's LEVEL_RGB
    if( aSeverity == "error" )
        return KIGFX::COLOR4D( 230 / 255.0, 60 / 255.0, 60 / 255.0, aAlpha );

    if( aSeverity == "warning" )
        return KIGFX::COLOR4D( 245 / 255.0, 180 / 255.0, 40 / 255.0, aAlpha );

    return KIGFX::COLOR4D( 90 / 255.0, 160 / 255.0, 240 / 255.0, aAlpha );
}


wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}


double mmOfIu( int v )
{
    return v / 1e6;
}


void selectIds( PCB_EDIT_FRAME* aFrame, const std::vector<std::string>& aIds )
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
}


/// A row of a label and a text field with a unit after it, in a static box.
wxTextCtrl* unitRow( wxStaticBoxSizer* aBox, const wxString& aLabel, const wxString& aValue, const wxString& aUnit,
                     int aLabelWidth )
{
    wxWindow*     p = aBox->GetStaticBox();
    wxBoxSizer*   row = new wxBoxSizer( wxHORIZONTAL );
    wxStaticText* label = new wxStaticText( p, wxID_ANY, aLabel );
    label->SetMinSize( wxSize( aLabelWidth, -1 ) );
    wxTextCtrl* ctrl = new wxTextCtrl( p, wxID_ANY, aValue );
    row->Add( label, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    row->Add( ctrl, 1, wxEXPAND );

    if( !aUnit.IsEmpty() )
        row->Add( new wxStaticText( p, wxID_ANY, aUnit ), 0, wxALIGN_CENTER_VERTICAL | wxLEFT, 4 );

    aBox->Add( row, 0, wxEXPAND | wxALL, 3 );
    return ctrl;
}


bool writeTextFile( const wxString& aPath, const std::string& aText )
{
    wxFFile f( aPath, wxS( "wb" ) );

    if( !f.IsOpened() )
        return false;

    return f.Write( aText.data(), aText.size() ) == aText.size() && f.Close();
}

} // namespace


namespace ANALYSIS
{

std::string ReadRulesFile( PCB_EDIT_FRAME* aFrame )
{
    wxString path = aFrame->GetBoard()->GetDesignRulesPath();
    wxFFile  f;

    if( path.IsEmpty() || !wxFileExists( path ) || !f.Open( path, wxS( "rb" ) ) )
        return std::string();

    std::string text;
    text.resize( (size_t) f.Length() );

    if( !text.empty() && f.Read( text.data(), text.size() ) != text.size() )
        return std::string();

    return text;
}


bool WriteRulesFile( PCB_EDIT_FRAME* aFrame, const std::string& aText, wxString& aError )
{
    BOARD*   board = aFrame->GetBoard();
    wxString path = board->GetDesignRulesPath();

    if( path.IsEmpty() )
    {
        aError = _( "Custom rules need a project: save the board in a project first." );
        return false;
    }

    if( !writeTextFile( path, aText ) )
    {
        aError = wxString::Format( _( "Cannot write %s." ), path );
        return false;
    }

    try
    {
        board->GetDesignSettings().m_DRCEngine->InitEngine( path );
    }
    catch( ... )
    {
        // the rules are saved; DRC reports a compile problem when it runs
    }

    aFrame->OnModify();
    return true;
}

} // namespace ANALYSIS


// ---------------------------------------------------------------- Manufacturing Checks

namespace
{

struct MFC_SETTINGS
{
    bool   asmRule = true;
    double spacing = 0.25;
    double edge = 0.5;
    bool   viaInPad = true, tombstone = true, fiducials = true, twoSided = true, show = true;
} s_mfc;


/// The Board Setup > Constraints minimum a .kicad_pro rule key names.
int BOARD_DESIGN_SETTINGS::* memberOf( const std::string& aKey )
{
    if( aKey == "min_track_width" )           return &BOARD_DESIGN_SETTINGS::m_TrackMinWidth;
    if( aKey == "min_clearance" )             return &BOARD_DESIGN_SETTINGS::m_MinClearance;
    if( aKey == "min_through_hole_diameter" ) return &BOARD_DESIGN_SETTINGS::m_MinThroughDrill;
    if( aKey == "min_via_diameter" )          return &BOARD_DESIGN_SETTINGS::m_ViasMinSize;
    if( aKey == "min_via_annular_width" )     return &BOARD_DESIGN_SETTINGS::m_ViasMinAnnularWidth;
    if( aKey == "min_hole_to_hole" )          return &BOARD_DESIGN_SETTINGS::m_HoleToHoleMin;
    if( aKey == "min_hole_clearance" )        return &BOARD_DESIGN_SETTINGS::m_HoleClearance;
    if( aKey == "min_copper_edge_clearance" ) return &BOARD_DESIGN_SETTINGS::m_CopperEdgeClearance;
    if( aKey == "min_text_height" )           return &BOARD_DESIGN_SETTINGS::m_MinSilkTextHeight;
    if( aKey == "min_text_thickness" )        return &BOARD_DESIGN_SETTINGS::m_MinSilkLineWidth;
    return nullptr;
}


std::map<std::string, double> boardMinimums( const BOARD* aBoard )
{
    std::map<std::string, double> out;
    const BOARD_DESIGN_SETTINGS&  bds = aBoard->GetDesignSettings();

    for( const FAB_KEY& k : FabProjectKeys() )
    {
        if( auto m = memberOf( k.key ) )
            out[k.key] = mmOfIu( bds.*m );
    }

    return out;
}


wxString fmtMm( const std::optional<double>& v )
{
    return v ? u8( Num( std::round( *v * 1000 ) / 1000, 3 ) + " mm" ) : wxString( wxS( "—" ) );
}

} // namespace


DIALOG_MANUFACTURING_CHECKS::DIALOG_MANUFACTURING_CHECKS( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Manufacturing Checks" ), false )
{
    m_left->SetMinSize( wxSize( FromDIP( 430 ), -1 ) );

    // ---- the fab process (DFM)
    wxStaticBoxSizer* fab = box( m_left, m_leftSizer, _( "Fab process (DFM)" ) );
    wxWindow*         fp = fab->GetStaticBox();
    m_fab = new wxChoice( fp, wxID_ANY );

    for( const FAB_PROCESS& p : FabProcesses() )
        m_fab->Append( u8( p.name ) );

    fab->Add( m_fab, 0, wxEXPAND | wxALL, 3 );

    m_caps = new wxListCtrl( fp, wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 230 ) ), wxLC_REPORT | wxLC_SINGLE_SEL );
    m_caps->InsertColumn( 0, _( "Minimum" ), wxLIST_FORMAT_LEFT, FromDIP( 200 ) );
    m_caps->InsertColumn( 1, wxS( "Fab" ), wxLIST_FORMAT_RIGHT, FromDIP( 90 ) );
    m_caps->InsertColumn( 2, _( "This board" ), wxLIST_FORMAT_RIGHT, FromDIP( 90 ) );
    fab->Add( m_caps, 0, wxEXPAND | wxALL, 3 );

    m_fabNote = new wxStaticText( fp, wxID_ANY, wxEmptyString );
    m_fabNote->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    fab->Add( m_fabNote, 0, wxEXPAND | wxALL, 3 );

    wxHyperlinkCtrl* link = new wxHyperlinkCtrl( fp, wxID_ANY, _( "Capabilities page" ), wxS( "https://jlcpcb.com" ) );
    fab->Add( link, 0, wxALL, 3 );

    m_tight = new wxStaticText( fp, wxID_ANY, wxEmptyString );
    fab->Add( m_tight, 0, wxEXPAND | wxALL, 3 );

    fab->Add( new wxStaticText( fp, wxID_ANY, _( "Custom rules added:" ) ), 0, wxLEFT | wxTOP, 3 );
    m_preview = new wxTextCtrl( fp, wxID_ANY, wxEmptyString, wxDefaultPosition, wxSize( -1, FromDIP( 130 ) ),
                                wxTE_MULTILINE | wxTE_READONLY | wxTE_DONTWRAP );
    m_preview->SetFont( wxFont( wxFontInfo( 8 ).Family( wxFONTFAMILY_TELETYPE ) ) );
    m_preview->SetMinSize( wxSize( -1, FromDIP( 90 ) ) );
    fab->Add( m_preview, 1, wxEXPAND | wxALL, 3 );

    wxBoxSizer* asmRow = new wxBoxSizer( wxHORIZONTAL );
    m_asmRule = new wxCheckBox( fp, wxID_ANY, _( "Add an assembly part-spacing rule" ) );
    m_asmRule->SetValue( s_mfc.asmRule );
    m_spacing = new wxTextCtrl( fp, wxID_ANY, u8( Num( s_mfc.spacing, 4 ) ), wxDefaultPosition,
                                wxSize( FromDIP( 60 ), -1 ) );
    asmRow->Add( m_asmRule, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 6 );
    asmRow->Add( m_spacing, 0, wxALIGN_CENTER_VERTICAL );
    asmRow->Add( new wxStaticText( fp, wxID_ANY, _( "mm" ) ), 0, wxALIGN_CENTER_VERTICAL | wxLEFT, 4 );
    fab->Add( asmRow, 0, wxEXPAND | wxALL, 3 );

    wxButton* apply = new wxButton( fp, wxID_ANY, _( "Apply Fab Rules" ) );
    fab->Add( apply, 0, wxALIGN_RIGHT | wxALL, 3 );
    m_leftSizer->GetItem( fab )->SetProportion( 1 );

    // ---- the assembly checks (DFA)
    wxStaticBoxSizer* dfa = box( m_left, m_leftSizer, _( "Assembly checks (DFA)" ) );
    m_edge = unitRow( dfa, _( "Parts to board edge:" ), u8( Num( s_mfc.edge, 4 ) ), _( "mm" ), FromDIP( 150 ) );
    wxWindow* dp = dfa->GetStaticBox();
    m_viaInPad = new wxCheckBox( dp, wxID_ANY, _( "Vias in SMD pads" ) );
    m_tombstone = new wxCheckBox( dp, wxID_ANY, _( "Tombstoning (one pad in a solid pour)" ) );
    m_fiducials = new wxCheckBox( dp, wxID_ANY, _( "Fiducials" ) );
    m_twoSided = new wxCheckBox( dp, wxID_ANY, _( "Parts on both sides" ) );
    m_viaInPad->SetValue( s_mfc.viaInPad );
    m_tombstone->SetValue( s_mfc.tombstone );
    m_fiducials->SetValue( s_mfc.fiducials );
    m_twoSided->SetValue( s_mfc.twoSided );

    for( wxCheckBox* c : { m_viaInPad, m_tombstone, m_fiducials, m_twoSided } )
        dfa->Add( c, 0, wxALL, 3 );

    m_showOnBoard = new wxCheckBox( m_left, wxID_ANY, _( "Show markers on the board" ) );
    m_showOnBoard->SetValue( s_mfc.show );
    m_leftSizer->Add( m_showOnBoard, 0, wxALL, 6 );

    m_findList = list( m_right, m_rightSizer, _( "Findings" ), { wxString(), _( "Check" ), _( "Part" ), _( "Description" ) },
                       260 );
    m_findList->SetColumnWidth( 0, FromDIP( 64 ) );
    m_findList->SetColumnWidth( 1, FromDIP( 100 ) );
    m_findList->SetColumnWidth( 2, FromDIP( 70 ) );
    m_findList->SetColumnWidth( 3, FromDIP( 900 ) );
    m_rightSizer->GetItem( (size_t) 0 )->SetProportion( 0 );
    m_rightSizer->GetItem( (size_t) 1 )->SetProportion( 1 );

    m_runButton->SetLabel( _( "Run Assembly Checks" ) );

    // the fab the rules file names, else the one that fits the copper count
    std::string dru = ReadRulesFile( m_frame );
    m_proc = AppliedFab( dru );

    if( !m_proc )
        m_proc = &SuggestProcess( m_frame->GetBoard()->GetCopperLayerCount() );

    for( size_t i = 0; i < FabProcesses().size(); i++ )
    {
        if( &FabProcesses()[i] == m_proc )
            m_fab->SetSelection( (int) i );
    }

    auto redraw = [this]( wxCommandEvent& )
    {
        drawFab();
    };

    m_fab->Bind( wxEVT_CHOICE,
                 [this, link]( wxCommandEvent& )
                 {
                     m_proc = &FabProcesses()[m_fab->GetSelection()];
                     link->SetURL( u8( m_proc->url ) );
                     drawFab();
                 } );
    m_asmRule->Bind( wxEVT_CHECKBOX, redraw );
    m_spacing->Bind( wxEVT_TEXT, redraw );
    apply->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { applyFab(); } );
    link->SetURL( u8( m_proc->url ) );

    m_findList->Bind( wxEVT_LIST_ITEM_SELECTED,
                      [this]( wxListEvent& e )
                      {
                          m_selected = (int) e.GetIndex();

                          if( m_selected >= 0 && m_selected < (int) m_found.size() )
                          {
                              const DFA_FINDING& f = m_found[m_selected];
                              selectIds( m_frame, f.ids );
                              restyle();
                              m_frame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( f.x ), pcbIUScale.mmToIU( f.y ) ) );
                          }
                      } );
    m_showOnBoard->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_mfc.show = m_showOnBoard->GetValue(); restyle(); } );

    setSummary( _( "Run the checks to list what would trouble an assembler." ) );
    drawFab();
    SetSize( FromDIP( wxSize( 1180, 860 ) ) );
}


void DIALOG_MANUFACTURING_CHECKS::drawFab()
{
    if( !m_proc )
        return;

    std::vector<CAP_ROW> rows = CapRows( *m_proc, boardMinimums( m_frame->GetBoard() ) );
    wxListItem           col;
    col.SetText( u8( m_proc->fab ) );
    col.SetMask( wxLIST_MASK_TEXT );
    m_caps->SetColumn( 1, col );
    m_caps->DeleteAllItems();

    int tight = 0;

    for( const CAP_ROW& r : rows )
    {
        if( !r.value )
            continue;

        long i = m_caps->InsertItem( m_caps->GetItemCount(), u8( r.label ) );
        m_caps->SetItem( i, 1, fmtMm( r.value ) );
        m_caps->SetItem( i, 2, fmtMm( r.current ) );

        if( r.tighter )
        {
            tight++;
            m_caps->SetItemTextColour( i, findingColour( "warning", 1 ).Darkened( 0.25 ).ToColour() );
        }
    }

    m_fabNote->SetLabel( u8( m_proc->notes ) );
    m_fabNote->Wrap( FromDIP( 400 ) );

    std::string fabName = m_proc->fab;
    m_tight->SetLabel( tight ? wxString::Format( _( "%d board minimum%s below what %s can make." ), tight,
                                                 tight == 1 ? wxS( " is" ) : wxS( "s are" ), u8( fabName ) )
                             : wxString::Format( _( "The board's minimums already meet %s's." ), u8( fabName ) ) );

    double spacing = numOf( m_spacing, 0.25 );
    s_mfc.asmRule = m_asmRule->GetValue();
    s_mfc.spacing = spacing;
    m_preview->SetValue( u8( FabRules( *m_proc, m_asmRule->GetValue() ? spacing : 0 ) ) );
    m_left->Layout();
}


void DIALOG_MANUFACTURING_CHECKS::applyFab()
{
    if( !m_proc )
        return;

    BOARD_DESIGN_SETTINGS& bds = m_frame->GetBoard()->GetDesignSettings();

    for( const FAB_KEY& k : FabProjectKeys() )
    {
        std::optional<double> v = m_proc->Field( k.field );
        auto                  m = memberOf( k.key );

        if( v && m )
            bds.*m = pcbIUScale.mmToIU( *v );
    }

    std::string block = FabRules( *m_proc, m_asmRule->GetValue() ? numOf( m_spacing, 0.25 ) : 0 );
    std::string next = WithFabBlock( ReadRulesFile( m_frame ), block );
    wxString    error;

    if( !WriteRulesFile( m_frame, next, error ) )
    {
        wxMessageBox( error, _( "Manufacturing Checks" ), wxOK | wxICON_ERROR, this );
        drawFab();
        return;
    }

    drawFab();
    m_tight->SetLabel( wxString::Format( _( "%s rules applied: run DRC to check the board against them." ),
                                         u8( m_proc->name ) ) );
}


std::function<void()> DIALOG_MANUFACTURING_CHECKS::prepareRun( wxString& aError )
{
    // the checks read footprints, courtyards and zones: they run here, on the board's own thread, and are quick
    DFA_OPTIONS o;
    o.partToEdge = std::max( 0.0, numOf( m_edge, 0.5 ) );
    o.viaInPad = m_viaInPad->GetValue();
    o.tombstone = m_tombstone->GetValue();
    o.fiducials = m_fiducials->GetValue();
    o.twoSided = m_twoSided->GetValue();
    s_mfc.edge = o.partToEdge;
    s_mfc.viaInPad = o.viaInPad;
    s_mfc.tombstone = o.tombstone;
    s_mfc.fiducials = o.fiducials;
    s_mfc.twoSided = o.twoSided;

    // printed electronics: once the project turns it on, uncovered ink crossings are assembly errors too
    if( PRINTED_SETTINGS ps = PrintedSettings( ProjectJson( m_frame ) ); ps.enabled )
        o.printed = ps;

    try
    {
        std::unique_ptr<PHYSICS> phys = ReadBoard( m_frame->GetBoard() );
        m_found = DfaFindings( *phys, o );
        m_ran = true;
    }
    catch( const ANALYSIS_ERROR& e )
    {
        aError = wxString::FromUTF8( e.what() );
        return nullptr;
    }

    return []() {};
}


void DIALOG_MANUFACTURING_CHECKS::showResult()
{
    m_selected = -1;
    m_findList->DeleteAllItems();

    int toFix = 0, info = 0;

    for( const DFA_FINDING& f : m_found )
    {
        ( f.severity == "info" ? info : toFix )++;

        long i = m_findList->InsertItem( m_findList->GetItemCount(),
                                         f.severity == "error" ? _( "Error" )
                                         : f.severity == "warning" ? _( "Warning" ) : _( "Info" ) );
        m_findList->SetItem( i, 1, u8( f.code ) );
        m_findList->SetItem( i, 2, u8( f.ref ) );
        m_findList->SetItem( i, 3, u8( f.message ) );
        m_findList->SetItemTextColour( i, findingColour( f.severity, 1 ).Darkened( 0.15 ).ToColour() );
    }

    if( m_found.empty() )
    {
        setSummary( _( "Nothing found." ) );
    }
    else
    {
        setSummary( esc( std::to_string( m_found.size() ) + " finding" + ( m_found.size() == 1 ? "" : "s" ) + ": "
                         + std::to_string( toFix ) + " to fix, " + std::to_string( info ) + " to know about." ) );
    }

    restyle();
}


void DIALOG_MANUFACTURING_CHECKS::restyle()
{
    std::vector<ANALYSIS_OVERLAY::PIN> pins;

    for( size_t i = 0; i < m_found.size(); i++ )
    {
        bool sel = (int) i == m_selected;
        pins.push_back( { m_found[i].x, m_found[i].y, sel ? 1.4 : 0.8, sel ? 0.2 : 0.12,
                          findingColour( m_found[i].severity, sel ? 1 : 0.85 ), true } );
    }

    setPins( std::move( pins ) );
}


// ---------------------------------------------------------------- Off-Grid Items

namespace
{

struct OFF_GRID_SETTINGS
{
    double tolerance = 0.001;
    bool   footprints = true, vias = true, tracks = true, graphics = false, show = true;
} s_og;


wxString g4( double v )
{
    return u8( Num( std::floor( v * 10000 + 0.5 ) / 10000, 4 ) );
}

} // namespace


DIALOG_OFF_GRID::DIALOG_OFF_GRID( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Off-Grid Items" ), false )
{
    VECTOR2D grid = m_frame->GetCanvas()->GetGAL()->GetGridSize();
    double   gx = grid.x > 0 ? grid.x / 1e6 : 0.1, gy = grid.y > 0 ? grid.y / 1e6 : gx;

    wxStaticBoxSizer* gb = box( m_left, m_leftSizer, _( "Grid" ) );
    m_gridX = unitRow( gb, _( "Grid X:" ), g4( gx ), _( "mm" ), FromDIP( 110 ) );
    m_gridY = unitRow( gb, _( "Grid Y:" ), g4( gy ), _( "mm" ), FromDIP( 110 ) );
    m_tol = unitRow( gb, _( "Tolerance:" ), g4( s_og.tolerance ), _( "mm" ), FromDIP( 110 ) );

    wxStaticBoxSizer* what = box( m_left, m_leftSizer, _( "Check" ) );
    wxWindow*         wp = what->GetStaticBox();
    m_fps = new wxCheckBox( wp, wxID_ANY, _( "Footprints" ) );
    m_vias = new wxCheckBox( wp, wxID_ANY, _( "Vias" ) );
    m_tracks = new wxCheckBox( wp, wxID_ANY, _( "Track ends (not on a pad or via)" ) );
    m_gfx = new wxCheckBox( wp, wxID_ANY, _( "Board graphics and text" ) );
    m_fps->SetValue( s_og.footprints );
    m_vias->SetValue( s_og.vias );
    m_tracks->SetValue( s_og.tracks );
    m_gfx->SetValue( s_og.graphics );

    for( wxCheckBox* c : { m_fps, m_vias, m_tracks, m_gfx } )
    {
        what->Add( c, 0, wxALL, 3 );
        c->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { run(); } );
    }

    m_showOnBoard = new wxCheckBox( m_left, wxID_ANY, _( "Show markers on the board" ) );
    m_showOnBoard->SetValue( s_og.show );
    m_leftSizer->Add( m_showOnBoard, 0, wxALL, 6 );

    note( m_left, m_leftSizer,
          _( "Lists what sits off the grid by more than the tolerance, measured from the board's grid origin. A track "
             "end on a pad or a via is where it has to be and is not listed. Fix moves a footprint, via or text by its "
             "anchor, and a track end together with every track end at the same point. Edit > Align to Grid does the "
             "same to a selection." ) );

    m_rowList = new wxListCtrl( m_right, wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 320 ) ), wxLC_REPORT );
    m_rowList->InsertColumn( 0, _( "Item" ), wxLIST_FORMAT_LEFT, FromDIP( 120 ) );
    m_rowList->InsertColumn( 1, _( "Ref / layer" ), wxLIST_FORMAT_LEFT, FromDIP( 120 ) );
    m_rowList->InsertColumn( 2, _( "Position" ), wxLIST_FORMAT_LEFT, FromDIP( 170 ) );
    m_rowList->InsertColumn( 3, _( "Off by" ), wxLIST_FORMAT_LEFT, FromDIP( 170 ) );
    wxStaticBoxSizer* lb = box( m_right, m_rightSizer, _( "Off the grid" ) );
    m_rowList->Reparent( lb->GetStaticBox() );
    lb->Add( m_rowList, 1, wxEXPAND | wxALL, 2 );

    wxBoxSizer* btns = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   fixSel = new wxButton( lb->GetStaticBox(), wxID_ANY, _( "Fix Selected" ) );
    wxButton*   fixAll = new wxButton( lb->GetStaticBox(), wxID_ANY, _( "Fix All" ) );
    wxButton*   csv = new wxButton( lb->GetStaticBox(), wxID_ANY, _( "Export CSV..." ) );
    btns->Add( fixSel, 0, wxALL, 3 );
    btns->Add( fixAll, 0, wxALL, 3 );
    btns->AddStretchSpacer();
    btns->Add( csv, 0, wxALL, 3 );
    lb->Add( btns, 0, wxEXPAND );
    m_rightSizer->GetItem( (size_t) 0 )->SetProportion( 0 );
    m_rightSizer->GetItem( lb )->SetProportion( 1 );

    m_runButton->SetLabel( _( "Find" ) );

    fixSel->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { fix( false ); } );
    fixAll->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { fix( true ); } );
    csv->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { exportCsv(); } );
    m_showOnBoard->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_og.show = m_showOnBoard->GetValue(); restyle(); } );

    for( wxTextCtrl* t : { m_gridX, m_gridY, m_tol } )
        t->Bind( wxEVT_TEXT_ENTER, [this]( wxCommandEvent& ) { run(); } );

    auto picked = [this]( wxListEvent& )
    {
        std::vector<std::string> ids;
        long                     last = -1, i = -1;

        while( ( i = m_rowList->GetNextItem( i, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED ) ) != -1 )
        {
            if( i < (long) m_rep.rows.size() )
            {
                ids.push_back( m_rep.rows[i].id );
                last = i;
            }
        }

        selectIds( m_frame, ids );
        restyle();

        if( last >= 0 )
        {
            const OFF_GRID_ROW& r = m_rep.rows[last];
            m_frame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( r.x ), pcbIUScale.mmToIU( r.y ) ) );
        }
    };

    m_rowList->Bind( wxEVT_LIST_ITEM_SELECTED, picked );

    SetSize( FromDIP( wxSize( 1000, 640 ) ) );
    CallAfter( [this]() { run(); } );
}


OFF_GRID_OPTIONS DIALOG_OFF_GRID::options()
{
    OFF_GRID_OPTIONS o;
    o.gx = numOf( m_gridX, 0 );
    o.gy = numOf( m_gridY, o.gx );
    o.tolerance = std::max( 0.0, numOf( m_tol, 0.001 ) );
    o.footprints = m_fps->GetValue();
    o.vias = m_vias->GetValue();
    o.tracks = m_tracks->GetValue();
    o.graphics = m_gfx->GetValue();
    s_og.tolerance = o.tolerance;
    s_og.footprints = o.footprints;
    s_og.vias = o.vias;
    s_og.tracks = o.tracks;
    s_og.graphics = o.graphics;
    return o;
}


std::function<void()> DIALOG_OFF_GRID::prepareRun( wxString& aError )
{
    try
    {
        m_rep = OffGridReport( m_frame->GetBoard(), options() );
        m_ran = true;
    }
    catch( const ANALYSIS_ERROR& e )
    {
        aError = wxString::FromUTF8( e.what() );
        return nullptr;
    }

    return []() {};
}


void DIALOG_OFF_GRID::showResult()
{
    static const std::map<std::string, wxString> KIND = { { "footprint", _( "Footprint" ) },
                                                          { "via", _( "Via" ) },
                                                          { "track_end", _( "Track end" ) } };

    m_rowList->DeleteAllItems();

    for( const OFF_GRID_ROW& r : m_rep.rows )
    {
        auto     k = KIND.find( r.kind );
        long     i = m_rowList->InsertItem( m_rowList->GetItemCount(), k != KIND.end() ? k->second : u8( r.name ) );
        m_rowList->SetItem( i, 1, u8( r.kind == "footprint" ? r.name : r.layer ) );
        m_rowList->SetItem( i, 2, g4( r.x ) + wxS( ", " ) + g4( r.y ) );
        m_rowList->SetItem( i, 3, g4( -r.dx ) + wxS( ", " ) + g4( -r.dy ) );
    }

    wxString grid = g4( m_rep.gx ) + wxS( " × " ) + g4( m_rep.gy );
    int      n = (int) m_rep.rows.size(), c = m_rep.checked;

    if( n )
    {
        setSummary( wxString::Format( _( "%d of %d item%s checked are off the %s grid." ), n, c,
                                      c == 1 ? wxString() : wxString( wxS( "s" ) ), grid ) );
    }
    else
    {
        setSummary( wxString::Format( _( "All %d item%s on the %s grid." ), c,
                                      c == 1 ? wxString( wxS( " is" ) ) : wxString( wxS( "s are" ) ), grid ) );
    }

    restyle();
}


void DIALOG_OFF_GRID::restyle()
{
    std::vector<ANALYSIS_OVERLAY::PIN> pins;

    for( size_t i = 0; i < m_rep.rows.size(); i++ )
    {
        bool sel = m_rowList->GetItemState( (long) i, wxLIST_STATE_SELECTED ) != 0;
        pins.push_back( { m_rep.rows[i].x, m_rep.rows[i].y, sel ? 0.6 : 0.35, sel ? 0.12 : 0.06,
                          findingColour( "warning", sel ? 1 : 0.8 ), false } );
    }

    setPins( std::move( pins ) );
}


void DIALOG_OFF_GRID::fix( bool aAll )
{
    std::vector<OFF_GRID_ROW> which;

    if( aAll )
    {
        which = m_rep.rows;
    }
    else
    {
        long i = -1;

        while( ( i = m_rowList->GetNextItem( i, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED ) ) != -1 )
        {
            if( i < (long) m_rep.rows.size() )
                which.push_back( m_rep.rows[i] );
        }
    }

    if( which.empty() )
    {
        wxMessageBox( _( "Pick the rows to fix first (Shift or Ctrl adds to the pick), or use Fix All." ),
                      _( "Off-Grid Items" ), wxOK | wxICON_INFORMATION, this );
        return;
    }

    m_frame->GetToolManager()->RunAction( ACTIONS::selectionClear );

    BOARD_COMMIT commit( m_frame );
    int          n = 0;

    try
    {
        n = FixOffGrid( m_frame->GetBoard(), which, options(),
                        [&]( BOARD_ITEM* aItem ) { commit.Modify( aItem ); } );
    }
    catch( const ANALYSIS_ERROR& e )
    {
        wxMessageBox( wxString::FromUTF8( e.what() ), _( "Off-Grid Items" ), wxOK | wxICON_ERROR, this );
        return;
    }

    if( n )
        commit.Push( _( "Fix Off-Grid Items" ) );

    run();
}


void DIALOG_OFF_GRID::exportCsv()
{
    wxFileName fn( m_frame->GetBoard()->GetFileName() );
    wxFileDialog dlg( this, _( "Export Off-Grid Items" ), fn.GetPath(), fn.GetName() + wxS( "-off-grid.csv" ),
                      wxS( "CSV (*.csv)|*.csv" ), wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    if( !writeTextFile( dlg.GetPath(), OffGridCsv( m_rep.rows ) + "\n" ) )
        wxMessageBox( _( "Cannot write the file." ), _( "Off-Grid Items" ), wxOK | wxICON_ERROR, this );
}


// ---------------------------------------------------------------- Reliability Analysis

namespace
{

struct REL_SETTINGS
{
    double   ambient = 40, years = 5;
    int      env = 0;
    wxString target;
} s_rel;

} // namespace


DIALOG_RELIABILITY::DIALOG_RELIABILITY( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Reliability Analysis" ), false )
{
    m_left->SetMinSize( wxSize( FromDIP( 400 ), -1 ) );   // room for the environment names
    wxStaticBoxSizer* cond = box( m_left, m_leftSizer, _( "Conditions" ) );
    m_ambient = unitRow( cond, _( "Ambient temperature:" ), u8( Num( s_rel.ambient, 1 ) ), wxS( "°C" ), FromDIP( 150 ) );

    wxBoxSizer* envRow = new wxBoxSizer( wxHORIZONTAL );
    wxStaticText* envLabel = new wxStaticText( cond->GetStaticBox(), wxID_ANY, _( "Environment:" ) );
    envLabel->SetMinSize( wxSize( FromDIP( 150 ), -1 ) );
    m_env = new wxChoice( cond->GetStaticBox(), wxID_ANY );

    for( const REL_ENVIRONMENT& e : RelEnvironments() )
        m_env->Append( u8( e.label ) );

    m_env->SetSelection( s_rel.env );
    envRow->Add( envLabel, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    envRow->Add( m_env, 1, wxEXPAND );
    cond->Add( envRow, 0, wxEXPAND | wxALL, 3 );

    m_years = unitRow( cond, _( "Mission time:" ), u8( Num( s_rel.years, 1 ) ), _( "years" ), FromDIP( 150 ) );
    m_target = unitRow( cond, _( "Required MTBF:" ), s_rel.target, _( "hours" ), FromDIP( 150 ) );
    m_target->SetHint( _( "none" ) );

    note( m_left, m_leftSizer,
          _( "Parts-count prediction for every fitted footprint. Typical commercial failure rates at 40 °C, scaled for "
             "temperature and environment; it ranks what limits the board. A footprint's \"Reliability Class\", "
             "\"FIT\" or \"Temperature\" field overrides what is read from its reference and library." ) );

    wxButton* csv = new wxButton( m_left, wxID_ANY, _( "Export as CSV..." ) );
    m_leftSizer->Add( csv, 0, wxALL, 6 );

    m_classList = list( m_right, m_rightSizer, _( "By class" ), { _( "Class" ), _( "Parts" ), _( "FIT" ), _( "Share" ) },
                        150 );
    m_classList->SetColumnWidth( 0, FromDIP( 260 ) );
    m_partList = list( m_right, m_rightSizer, _( "By part (click to select)" ),
                       { _( "Ref" ), _( "Class" ), _( "Base FIT" ), wxS( "πT" ), _( "Joints" ), _( "FIT" ),
                         _( "Share" ), _( "From" ) },
                       220 );
    m_partList->SetColumnWidth( 0, FromDIP( 70 ) );
    m_partList->SetColumnWidth( 1, FromDIP( 220 ) );
    m_partList->SetColumnWidth( 7, FromDIP( 200 ) );
    m_rightSizer->GetItem( (size_t) 0 )->SetProportion( 1 );

    for( wxTextCtrl* t : { m_ambient, m_years, m_target } )
        t->Bind( wxEVT_TEXT_ENTER, [this]( wxCommandEvent& ) { run(); } );

    m_env->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { run(); } );
    csv->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { exportCsv(); } );
    m_partList->Bind( wxEVT_LIST_ITEM_SELECTED,
                      [this]( wxListEvent& e )
                      {
                          if( !m_res || e.GetIndex() < 0 || e.GetIndex() >= (long) m_res->rows.size() )
                              return;

                          std::string              ref = m_res->rows[e.GetIndex()].ref;
                          std::vector<std::string> ids;

                          for( FOOTPRINT* fp : m_frame->GetBoard()->Footprints() )
                          {
                              if( fp->GetReference().ToStdString() == ref )
                                  ids.push_back( fp->m_Uuid.AsStdString() );
                          }

                          selectIds( m_frame, ids );
                      } );

    SetSize( FromDIP( wxSize( 1100, 760 ) ) );
    CallAfter( [this]() { run(); } );
}


std::function<void()> DIALOG_RELIABILITY::prepareRun( wxString& aError )
{
    REL_OPTIONS o;
    o.ambientC = numOf( m_ambient, 40 );
    o.environment = RelEnvironments()[std::max( 0, m_env->GetSelection() )].key;
    double years = std::max( 0.1, numOf( m_years, 5 ) );
    o.missionH = years * 8760;

    wxString t = m_target->GetValue();
    std::string digits;

    // the web keeps digits, the point and an exponent: "50,000 h" is 50000
    for( wxUniChar c : t )
    {
        if( ( c >= '0' && c <= '9' ) || c == '.' || c == 'e' || c == 'E' || c == '+' )
            digits += (char) c;
    }

    double target = digits.empty() ? 0 : std::atof( digits.c_str() );

    if( target > 0 )
        o.targetMtbfH = target;

    s_rel.ambient = *o.ambientC;
    s_rel.years = years;
    s_rel.env = std::max( 0, m_env->GetSelection() );
    s_rel.target = t;

    m_res = std::make_unique<REL_RESULT>( Reliability( ReliabilityParts( m_frame->GetBoard() ), o ) );
    (void) aError;
    return []() {};
}


void DIALOG_RELIABILITY::showResult()
{
    if( !m_res )
        return;

    const REL_RESULT& r = *m_res;
    char              pct[32];
    snprintf( pct, sizeof pct, "%.2f", r.reliability * 100 );

    wxString html = wxString::Format(
            wxS( "<p>Failure rate <b>%s FIT</b> &nbsp; MTBF <b>%s h</b> (%s years) &nbsp; Surviving %s years <b>%s "
                 "%%</b> &nbsp; %d parts</p>" ),
            u8( Num( r.fit, 2 ) ), u8( Grouped( r.mtbfH ) ), u8( Num( r.mtbfYears, 1 ) ),
            u8( Num( numOf( m_years, 5 ), 1 ) ), wxString::FromUTF8( pct ), r.parts );

    for( const REL_FINDING& f : r.findings )
    {
        if( f.rule == "reliability.mtbf" )
            continue;

        wxString colour = f.level == "error" ? wxS( "#cc3333" ) : f.level == "warning" ? wxS( "#b7791f" ) : wxString();
        wxString lead = f.level == "error" ? _( "Error" ) : f.level == "warning" ? _( "Warning" ) : _( "Note" );
        html << ( colour.IsEmpty() ? wxString( wxS( "<div>" ) ) : wxS( "<div><font color='" ) + colour + wxS( "'>" ) )
             << lead << wxS( ": " ) << esc( f.message )
             << ( colour.IsEmpty() ? wxS( "</div>" ) : wxS( "</font></div>" ) );
    }

    setSummary( html );

    m_classList->DeleteAllItems();

    for( const REL_CLASS_ROW& c : r.byClass )
    {
        long i = m_classList->InsertItem( m_classList->GetItemCount(), u8( c.cls ) );
        m_classList->SetItem( i, 1, wxString::Format( wxS( "%d" ), c.parts ) );
        m_classList->SetItem( i, 2, wxString::Format( wxS( "%.2f" ), c.fit ) );
        m_classList->SetItem( i, 3, wxString::Format( wxS( "%.1f %%" ), c.share * 100 ) );
    }

    m_partList->DeleteAllItems();

    for( size_t k = 0; k < r.rows.size() && k < 200; k++ )
    {
        const REL_ROW& x = r.rows[k];
        long           i = m_partList->InsertItem( m_partList->GetItemCount(), u8( x.ref ) );
        m_partList->SetItem( i, 1, u8( x.cls ) );
        m_partList->SetItem( i, 2, wxString::Format( wxS( "%.2f" ), x.baseFit ) );
        m_partList->SetItem( i, 3, wxString::Format( wxS( "%.2f" ), x.piT ) );
        m_partList->SetItem( i, 4, wxString::Format( wxS( "%.2f" ), x.joints ) );
        m_partList->SetItem( i, 5, wxString::Format( wxS( "%.3f" ), x.fit ) );
        m_partList->SetItem( i, 6, wxString::Format( wxS( "%.1f %%" ), x.share * 100 ) );
        m_partList->SetItem( i, 7, u8( x.source ) );
    }
}


void DIALOG_RELIABILITY::exportCsv()
{
    if( !m_res )
        return;

    wxFileName   fn( m_frame->GetBoard()->GetFileName() );
    wxFileDialog dlg( this, _( "Export Reliability" ), fn.GetPath(), wxS( "reliability.csv" ),
                      wxS( "CSV (*.csv)|*.csv" ), wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    // the web's reliability.csv, column for column
    auto n = []( double v ) { return Num( v, 6 ); };
    std::string out = "ref,class,base_fit,pi_t,pi_e,joints_fit,fit,share,source\n";

    for( const REL_ROW& r : m_res->rows )
    {
        out += r.ref + ",\"" + r.cls + "\"," + n( r.baseFit ) + "," + n( r.piT ) + "," + n( r.piE ) + ","
               + n( r.joints ) + "," + n( r.fit ) + "," + n( r.share ) + ",\"" + r.source + "\"\n";
    }

    out += "\ntotal_fit," + n( m_res->fit ) + "\nmtbf_h," + n( m_res->mtbfH ) + "\nambient_c," + n( m_res->ambientC )
           + "\nenvironment,\"" + m_res->environment + "\"\n";

    if( !writeTextFile( dlg.GetPath(), out ) )
        wxMessageBox( _( "Cannot write the file." ), _( "Reliability Analysis" ), wxOK | wxICON_ERROR, this );
}


// ---------------------------------------------------------------- Clearance Matrix

namespace
{

/// An empty cell shows, greyed, the clearance the net classes give without it (the web's placeholder).
class HINT_RENDERER : public wxGridCellStringRenderer
{
public:
    explicit HINT_RENDERER( const wxString& aHint ) : m_hint( aHint ) {}

    void Draw( wxGrid& aGrid, wxGridCellAttr& aAttr, wxDC& aDC, const wxRect& aRect, int aRow, int aCol,
               bool aSelected ) override
    {
        wxGridCellStringRenderer::Draw( aGrid, aAttr, aDC, aRect, aRow, aCol, aSelected );

        if( aGrid.GetCellValue( aRow, aCol ).IsEmpty() && !m_hint.IsEmpty() )
        {
            aDC.SetTextForeground( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
            aDC.SetFont( aAttr.GetFont() );
            wxRect r = aRect;
            r.Deflate( 4, 0 );
            aDC.DrawLabel( m_hint, r, wxALIGN_RIGHT | wxALIGN_CENTER_VERTICAL );
        }
    }

    wxGridCellRenderer* Clone() const override { return new HINT_RENDERER( m_hint ); }

private:
    wxString m_hint;
};

} // namespace


DIALOG_CLEARANCE_MATRIX::DIALOG_CLEARANCE_MATRIX( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Clearance Matrix" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    std::shared_ptr<NET_SETTINGS> ns = m_frame->Prj().GetProjectFile().NetSettings();
    std::vector<std::pair<std::string, double>> classes;

    classes.emplace_back( "Default", ns->GetDefaultNetclass()->HasClearance()
                                             ? mmOfIu( ns->GetDefaultNetclass()->GetClearance() )
                                             : 0.2 );

    for( const auto& [name, nc] : ns->GetNetclasses() )
    {
        if( name == wxS( "Default" ) )
            continue;

        classes.emplace_back( name.ToStdString( wxConvUTF8 ), nc->HasClearance() ? mmOfIu( nc->GetClearance() ) : 0 );
    }

    for( const auto& c : classes )
        m_classes.push_back( c.first );

    m_dru = ReadRulesFile( m_frame );

    std::map<std::pair<std::string, std::string>, double> have;

    for( const MATRIX_CELL& c : ReadMatrix( m_dru ) )
        have[std::minmax( c.a, c.b )] = c.mm;

    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* intro = new wxStaticText( this, wxID_ANY,
            _( "Clearance (mm) between copper of two net classes. An empty cell uses the larger of the two net "
               "classes' own clearances (shown greyed). Saved as custom rules, which DRC, the router and zone fills "
               "follow." ) );
    intro->Wrap( FromDIP( 620 ) );
    outer->Add( intro, 0, wxEXPAND | wxALL, 8 );

    int n = (int) classes.size();
    m_grid = new WX_GRID( this, wxID_ANY );
    m_grid->CreateGrid( n, n );
    m_grid->SetDefaultColSize( FromDIP( 90 ) );
    m_grid->SetDefaultCellAlignment( wxALIGN_RIGHT, wxALIGN_CENTER );

    for( int i = 0; i < n; i++ )
    {
        wxString name = u8( classes[i].first );
        m_grid->SetRowLabelValue( i, name );
        m_grid->SetColLabelValue( i, name );

        for( int j = 0; j < n; j++ )
        {
            if( j < i )
            {
                m_grid->SetReadOnly( i, j );
                m_grid->SetCellBackgroundColour( i, j, wxSystemSettings::GetColour( wxSYS_COLOUR_BTNFACE ) );
                continue;
            }

            double own = std::max( classes[i].second, classes[j].second );
            auto   it = have.find( std::minmax( classes[i].first, classes[j].first ) );

            if( it != have.end() )
            {
                m_grid->SetCellValue( i, j, u8( Num( it->second, 4 ) ) );
                m_grid->SetCellTextColour( i, j, wxColour( 0, 128, 128 ) );
            }

            m_grid->SetCellRenderer( i, j, new HINT_RENDERER( own > 0 ? u8( Num( own, 4 ) ) : wxString() ) );
        }
    }

    // the row labels as wide as the longest class name (wxGRID_AUTOSIZE before the labels exist sizes to nothing)
    int labelW = FromDIP( 60 );

    for( const auto& [name, clearance] : classes )
        labelW = std::max( labelW, m_grid->GetTextExtent( u8( name ) ).x + FromDIP( 16 ) );

    m_grid->SetRowLabelSize( labelW );
    m_grid->SetMinSize( wxSize( std::min( FromDIP( 900 ), labelW + n * FromDIP( 90 ) + FromDIP( 20 ) ),
                                std::min( FromDIP( 420 ), m_grid->GetColLabelSize() + n * m_grid->GetDefaultRowSize()
                                                                  + FromDIP( 20 ) ) ) );
    outer->Add( m_grid, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    wxStdDialogButtonSizer* buttons = new wxStdDialogButtonSizer();
    wxButton*               ok = new wxButton( this, wxID_OK, _( "Save" ) );
    buttons->AddButton( ok );
    buttons->AddButton( new wxButton( this, wxID_CANCEL ) );
    buttons->Realize();
    outer->Add( buttons, 0, wxEXPAND | wxALL, 8 );

    SetSizerAndFit( outer );
    Centre();
}


bool DIALOG_CLEARANCE_MATRIX::TransferDataFromWindow()
{
    if( !m_grid->CommitPendingChanges() )
        return false;

    std::vector<MATRIX_CELL> next;
    int                      n = (int) m_classes.size();

    for( int i = 0; i < n; i++ )
    {
        for( int j = i; j < n; j++ )
        {
            wxString t = m_grid->GetCellValue( i, j ).Strip( wxString::both );

            if( t.IsEmpty() )
                continue;

            t.Replace( wxS( "," ), wxS( "." ) );
            t.Replace( wxS( "mm" ), wxEmptyString );
            double v = 0;

            if( !t.Strip( wxString::both ).ToCDouble( &v ) || !( v > 0 ) )
            {
                m_grid->SetGridCursor( i, j );
                wxMessageBox( wxString::Format( _( "%s to %s: enter a clearance above zero." ), u8( m_classes[i] ),
                                                u8( m_classes[j] ) ),
                              _( "Clearance Matrix" ), wxOK | wxICON_WARNING, this );
                return false;
            }

            next.push_back( { m_classes[i], m_classes[j], v } );
        }
    }

    wxString error;

    if( !WriteRulesFile( m_frame, WithMatrix( m_dru, next ), error ) )
    {
        wxMessageBox( error, _( "Clearance Matrix" ), wxOK | wxICON_ERROR, this );
        return false;
    }

    return true;
}
