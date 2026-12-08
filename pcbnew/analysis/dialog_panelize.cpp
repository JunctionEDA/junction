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

#include "dialog_panelize.h"
#include "board_physics.h"   // ANALYSIS_ERROR, Num
#include "panelize.h"

#include <algorithm>
#include <cmath>

#include <board.h>
#include <pcb_edit_frame.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/config.h>
#include <wx/dcbuffer.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/filename.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/panel.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/spinctrl.h>
#include <wx/statbox.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>

using json = nlohmann::json;
using namespace ANALYSIS;

static const wxString PANEL_KEY = wxS( "/Junction/Panelize" );

static wxString u8( const std::string& s ) { return wxString::FromUTF8( s ); }

static double numOf( const wxTextCtrl* aCtrl, double aDefault )
{
    double v = 0;
    return aCtrl->GetValue().ToCDouble( &v ) ? v : aDefault;
}

static void freeBoard( BOARD* aBoard )
{
    delete aBoard;
}


DIALOG_PANELIZE::DIALOG_PANELIZE( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Panelize (Board Array)" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    json saved = json::object();
    wxString text;

    if( wxConfigBase::Get() && wxConfigBase::Get()->Read( PANEL_KEY, &text ) )
    {
        saved = json::parse( text.ToStdString(), nullptr, false );

        if( !saved.is_object() )
            saved = json::object();
    }

    auto sv = [&]( const char* k, auto aDefault ) { return saved.value( k, aDefault ); };

    wxFileName fn( aFrame->GetBoard()->GetFileName() );
    ENTRY      self;
    self.name = fn.GetName().IsEmpty() ? std::string( "This board" ) : std::string( fn.GetName().ToUTF8() );
    self.nx = sv( "nx", 2 );
    self.ny = sv( "ny", 2 );
    self.yinyang = sv( "yinyang", false );
    m_entries.push_back( std::move( self ) );

    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );
    wxBoxSizer* cols = new wxBoxSizer( wxHORIZONTAL );
    wxBoxSizer* left = new wxBoxSizer( wxVERTICAL );

    // the boards: this one first, then any added from files
    wxStaticBoxSizer* boardsBox = new wxStaticBoxSizer( wxVERTICAL, this, _( "Boards" ) );
    m_boards = new wxListCtrl( boardsBox->GetStaticBox(), wxID_ANY, wxDefaultPosition,
                               wxSize( FromDIP( 330 ), FromDIP( 110 ) ), wxLC_REPORT | wxLC_SINGLE_SEL );
    m_boards->InsertColumn( 0, _( "Board" ), wxLIST_FORMAT_LEFT, FromDIP( 140 ) );
    m_boards->InsertColumn( 1, _( "Copies" ), wxLIST_FORMAT_LEFT, FromDIP( 70 ) );
    m_boards->InsertColumn( 2, _( "Size" ), wxLIST_FORMAT_LEFT, FromDIP( 110 ) );
    boardsBox->Add( m_boards, 1, wxEXPAND | wxBOTTOM, 4 );

    wxBoxSizer* entryRow = new wxBoxSizer( wxHORIZONTAL );
    entryRow->Add( new wxStaticText( boardsBox->GetStaticBox(), wxID_ANY, _( "Columns:" ) ), 0,
                   wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    m_nx = new wxSpinCtrl( boardsBox->GetStaticBox(), wxID_ANY, wxEmptyString, wxDefaultPosition,
                           wxSize( FromDIP( 60 ), -1 ), wxSP_ARROW_KEYS, 1, 40, 2 );
    entryRow->Add( m_nx, 0, wxRIGHT, 8 );
    entryRow->Add( new wxStaticText( boardsBox->GetStaticBox(), wxID_ANY, _( "Rows:" ) ), 0,
                   wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    m_ny = new wxSpinCtrl( boardsBox->GetStaticBox(), wxID_ANY, wxEmptyString, wxDefaultPosition,
                           wxSize( FromDIP( 60 ), -1 ), wxSP_ARROW_KEYS, 1, 40, 2 );
    entryRow->Add( m_ny, 0, wxRIGHT, 8 );
    m_yinyang = new wxCheckBox( boardsBox->GetStaticBox(), wxID_ANY, _( "Yin-yang" ) );
    m_yinyang->SetToolTip( _( "Turn every other copy by 180 degrees" ) );
    entryRow->Add( m_yinyang, 0, wxALIGN_CENTER_VERTICAL );
    boardsBox->Add( entryRow, 0, wxBOTTOM, 4 );

    wxBoxSizer* boardBtns = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   addBtn = new wxButton( boardsBox->GetStaticBox(), wxID_ANY, _( "Add Board..." ) );
    wxButton*   removeBtn = new wxButton( boardsBox->GetStaticBox(), wxID_ANY, _( "Remove" ) );
    boardBtns->Add( addBtn, 0, wxRIGHT, 4 );
    boardBtns->Add( removeBtn, 0, wxRIGHT, 12 );
    boardBtns->Add( new wxStaticText( boardsBox->GetStaticBox(), wxID_ANY, _( "Blocks:" ) ), 0,
                    wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    m_arrange = new wxChoice( boardsBox->GetStaticBox(), wxID_ANY );
    m_arrange->Append( _( "Side by side" ) );
    m_arrange->Append( _( "One under the other" ) );
    m_arrange->SetSelection( sv( "arrange", std::string( "row" ) ) == "column" ? 1 : 0 );
    boardBtns->Add( m_arrange, 0 );
    boardsBox->Add( boardBtns, 0 );
    left->Add( boardsBox, 0, wxEXPAND | wxBOTTOM, 8 );

    // the panel's options
    wxFlexGridSizer* form = new wxFlexGridSizer( 3, 4, 8 );

    auto field = [&]( const wxString& aLabel, double aValue, const wxString& aUnit ) -> wxTextCtrl*
    {
        form->Add( new wxStaticText( this, wxID_ANY, aLabel ), 0, wxALIGN_CENTER_VERTICAL );
        wxTextCtrl* t = new wxTextCtrl( this, wxID_ANY, u8( Num( aValue, 3 ) ), wxDefaultPosition,
                                        wxSize( FromDIP( 80 ), -1 ), wxTE_PROCESS_ENTER );
        form->Add( t, 0, wxEXPAND );
        form->Add( new wxStaticText( this, wxID_ANY, aUnit ), 0, wxALIGN_CENTER_VERTICAL );
        t->Bind( wxEVT_TEXT_ENTER, [this]( wxCommandEvent& ) { refresh(); } );
        t->Bind( wxEVT_KILL_FOCUS, [this]( wxFocusEvent& e ) { refresh(); e.Skip(); } );
        return t;
    };

    auto choice = [&]( const wxString& aLabel, const std::vector<wxString>& aItems, int aSel ) -> wxChoice*
    {
        form->Add( new wxStaticText( this, wxID_ANY, aLabel ), 0, wxALIGN_CENTER_VERTICAL );
        wxChoice* c = new wxChoice( this, wxID_ANY );

        for( const wxString& s : aItems )
            c->Append( s );

        c->SetSelection( aSel );
        form->Add( c, 0, wxEXPAND );
        form->AddSpacer( 0 );
        c->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { refresh(); } );
        return c;
    };

    std::string sep = sv( "separation", std::string( "tabs" ) );
    m_separation = choice( _( "Separation:" ), { _( "Tabs (milled channels)" ), _( "Mouse bites" ), _( "V-score" ) },
                           sep == "mousebites" ? 1 : sep == "vscore" ? 2 : 0 );
    m_spacing = field( _( "Spacing:" ), sv( "spacing", 2.0 ), _( "mm" ) );
    std::string rails = sv( "rails", std::string( "tb" ) );
    m_rails = choice( _( "Rails:" ), { _( "Top and bottom" ), _( "Left and right" ), _( "All four sides" ), _( "None" ) },
                      rails == "lr" ? 1 : rails == "all" ? 2 : rails == "none" ? 3 : 0 );
    m_railWidth = field( _( "Rail width:" ), sv( "rail_width", 5.0 ), _( "mm" ) );
    m_tabWidth = field( _( "Tab width:" ), sv( "tab_width", 3.0 ), _( "mm" ) );

    form->Add( new wxStaticText( this, wxID_ANY, _( "Tabs per edge:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_tabsPerEdge = new wxSpinCtrl( this, wxID_ANY, wxEmptyString, wxDefaultPosition, wxSize( FromDIP( 80 ), -1 ),
                                    wxSP_ARROW_KEYS, 0, 8, sv( "tabs_per_edge", 0 ) );
    form->Add( m_tabsPerEdge, 0, wxEXPAND );
    form->Add( new wxStaticText( this, wxID_ANY, _( "0: automatic" ) ), 0, wxALIGN_CENTER_VERTICAL );

    std::string fid = sv( "fiducials", std::string() );
    m_fiducials = choice( _( "Fiducials:" ), { _( "Automatic" ), _( "Top side" ), _( "Both sides" ), _( "None" ) },
                          fid == "top" ? 1 : fid == "both" ? 2 : fid == "none" ? 3 : 0 );
    m_toolingDrill = field( _( "Tooling hole:" ), sv( "tooling_drill", 2.0 ), _( "mm" ) );
    m_mill = field( _( "Router bit:" ), sv( "mill_diameter", 2.0 ), _( "mm" ) );
    m_maxSize = field( _( "Largest panel:" ), sv( "max_size", 480.0 ), _( "mm square" ) );

    form->Add( new wxStaticText( this, wxID_ANY, _( "Name on the rail:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_name = new wxTextCtrl( this, wxID_ANY, u8( m_entries[0].name ) + wxS( "-panel" ) );
    form->Add( m_name, 0, wxEXPAND );
    form->AddSpacer( 0 );
    left->Add( form, 0, wxBOTTOM, 8 );

    m_tooling = new wxCheckBox( this, wxID_ANY, _( "Tooling holes on the rails" ) );
    m_tooling->SetValue( sv( "tooling_holes", true ) );
    left->Add( m_tooling, 0, wxBOTTOM, 4 );
    m_dimensions = new wxCheckBox( this, wxID_ANY, _( "Dimensions on User.Drawings" ) );
    m_dimensions->SetValue( sv( "dimensions", true ) );
    left->Add( m_dimensions, 0, wxBOTTOM, 8 );

    wxButton* saveBtn = new wxButton( this, wxID_ANY, _( "Save Panel As..." ) );
    left->Add( saveBtn, 0 );
    cols->Add( left, 0, wxRIGHT, 12 );

    // the preview, what it holds, and the panel checks
    wxBoxSizer* right = new wxBoxSizer( wxVERTICAL );
    m_preview = new wxPanel( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 560 ), FromDIP( 330 ) ) );
    m_preview->SetBackgroundStyle( wxBG_STYLE_PAINT );
    right->Add( m_preview, 1, wxEXPAND | wxBOTTOM, 6 );
    m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
    right->Add( m_summary, 0, wxEXPAND | wxBOTTOM, 6 );
    m_checks = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 560 ), FromDIP( 130 ) ),
                               wxLC_REPORT | wxLC_SINGLE_SEL );
    m_checks->InsertColumn( 0, _( "Check" ), wxLIST_FORMAT_LEFT, FromDIP( 80 ) );
    m_checks->InsertColumn( 1, _( "Board" ), wxLIST_FORMAT_LEFT, FromDIP( 50 ) );
    m_checks->InsertColumn( 2, _( "Message" ), wxLIST_FORMAT_LEFT, FromDIP( 420 ) );
    right->Add( m_checks, 0, wxEXPAND );
    cols->Add( right, 1, wxEXPAND );
    outer->Add( cols, 1, wxEXPAND | wxALL, 8 );

    wxStdDialogButtonSizer* std = new wxStdDialogButtonSizer();
    std->AddButton( new wxButton( this, wxID_CANCEL, _( "Close" ) ) );
    std->Realize();
    outer->Add( std, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    SetSizerAndFit( outer );
    Centre();

    m_preview->Bind( wxEVT_PAINT, [this]( wxPaintEvent& ) { paintPreview(); } );
    m_preview->Bind( wxEVT_SIZE, [this]( wxSizeEvent& e ) { m_preview->Refresh(); e.Skip(); } );
    m_boards->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& e ) { selectEntry( (int) e.GetIndex() ); } );

    auto entryChanged = [this]()
    {
        if( m_selected < 0 || m_selected >= (int) m_entries.size() )
            return;

        m_entries[m_selected].nx = m_nx->GetValue();
        m_entries[m_selected].ny = m_ny->GetValue();
        m_entries[m_selected].yinyang = m_yinyang->GetValue();
        fillBoards();
        refresh();
    };

    m_nx->Bind( wxEVT_SPINCTRL, [=]( wxSpinEvent& ) { entryChanged(); } );
    m_ny->Bind( wxEVT_SPINCTRL, [=]( wxSpinEvent& ) { entryChanged(); } );
    m_yinyang->Bind( wxEVT_CHECKBOX, [=]( wxCommandEvent& ) { entryChanged(); } );
    m_arrange->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { refresh(); } );
    m_tabsPerEdge->Bind( wxEVT_SPINCTRL, [this]( wxSpinEvent& ) { refresh(); } );
    m_tooling->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { refresh(); } );
    m_dimensions->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { refresh(); } );
    m_name->Bind( wxEVT_KILL_FOCUS, [this]( wxFocusEvent& e ) { refresh(); e.Skip(); } );
    addBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { addBoard(); } );
    removeBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { removeBoard(); } );
    saveBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { savePanel(); } );

    fillBoards();
    selectEntry( 0 );
    refresh();
}


DIALOG_PANELIZE::~DIALOG_PANELIZE()
{
    if( wxConfigBase::Get() )
    {
        json o = options();
        o["nx"] = m_entries[0].nx;
        o["ny"] = m_entries[0].ny;
        o["yinyang"] = m_entries[0].yinyang;
        o["mill_diameter"] = numOf( m_mill, 2 );
        o["max_size"] = numOf( m_maxSize, 480 );
        o.erase( "checks" );
        o.erase( "name" );
        wxConfigBase::Get()->Write( PANEL_KEY, u8( o.dump() ) );
    }
}


json DIALOG_PANELIZE::options() const
{
    static const char* seps[] = { "tabs", "mousebites", "vscore" };
    static const char* rails[] = { "tb", "lr", "all", "none" };
    static const char* fids[] = { "", "top", "both", "none" };

    json o = { { "separation", seps[std::max( 0, m_separation->GetSelection() )] },
               { "spacing", numOf( m_spacing, 2 ) },
               { "rails", rails[std::max( 0, m_rails->GetSelection() )] },
               { "rail_width", numOf( m_railWidth, 5 ) },
               { "tab_width", numOf( m_tabWidth, 3 ) },
               { "tabs_per_edge", m_tabsPerEdge->GetValue() },
               { "fiducials", fids[std::max( 0, m_fiducials->GetSelection() )] },
               { "tooling_holes", m_tooling->GetValue() },
               { "tooling_drill", numOf( m_toolingDrill, 2 ) },
               { "dimensions", m_dimensions->GetValue() },
               { "arrange", m_arrange->GetSelection() == 1 ? "column" : "row" },
               { "name", std::string( m_name->GetValue().ToUTF8() ) } };

    double big = numOf( m_maxSize, 480 );
    o["checks"] = { { "mill_diameter", numOf( m_mill, 2 ) }, { "max_width", big }, { "max_height", big } };
    return o;
}


void DIALOG_PANELIZE::fillBoards()
{
    m_boards->DeleteAllItems();
    const json& sizes = m_result.contains( "board_sizes" ) ? m_result["board_sizes"] : json::array();

    for( size_t i = 0; i < m_entries.size(); i++ )
    {
        const ENTRY& e = m_entries[i];
        long         row = m_boards->InsertItem( (long) i, u8( e.name ) + ( i == 0 ? _( " (this board)" ) : wxString() ) );
        m_boards->SetItem( row, 1, wxString::Format( wxS( "%d x %d%s" ), e.nx, e.ny, e.yinyang ? wxS( " YY" ) : wxS( "" ) ) );

        if( i < sizes.size() )
        {
            m_boards->SetItem( row, 2, wxString::Format( wxS( "%s x %s mm" ), u8( Num( sizes[i][0].get<double>(), 2 ) ),
                                                         u8( Num( sizes[i][1].get<double>(), 2 ) ) ) );
        }
    }

    if( m_selected >= 0 && m_selected < m_boards->GetItemCount() )
        m_boards->SetItemState( m_selected, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );
}


void DIALOG_PANELIZE::selectEntry( int aIndex )
{
    if( aIndex < 0 || aIndex >= (int) m_entries.size() )
        return;

    m_selected = aIndex;
    m_nx->SetValue( m_entries[aIndex].nx );
    m_ny->SetValue( m_entries[aIndex].ny );
    m_yinyang->SetValue( m_entries[aIndex].yinyang );
}


void DIALOG_PANELIZE::addBoard()
{
    wxFileName  here( m_frame->GetBoard()->GetFileName() );
    wxFileDialog dlg( this, _( "Add a Board to the Panel" ), here.GetPath(), wxEmptyString,
                      _( "KiCad boards (*.kicad_pcb)|*.kicad_pcb" ), wxFD_OPEN | wxFD_FILE_MUST_EXIST );

    if( dlg.ShowModal() != wxID_OK )
        return;

    wxFFile  f( dlg.GetPath(), wxS( "rb" ) );
    wxString text;

    if( !f.IsOpened() || !f.ReadAll( &text, wxConvUTF8 ) )
    {
        wxMessageBox( _( "The board could not be read." ), _( "Panelize" ), wxOK | wxICON_ERROR, this );
        return;
    }

    ENTRY e;

    try
    {
        e.board = std::unique_ptr<BOARD, void ( * )( BOARD* )>( ReadBoardText( std::string( text.ToUTF8() ) ),
                                                                &freeBoard );
    }
    catch( const ANALYSIS_ERROR& err )
    {
        wxMessageBox( u8( err.what() ), _( "Panelize" ), wxOK | wxICON_ERROR, this );
        return;
    }

    e.name = std::string( wxFileName( dlg.GetPath() ).GetName().ToUTF8() );
    e.path = std::string( dlg.GetPath().ToUTF8() );
    e.nx = 1;
    e.ny = 1;
    m_entries.push_back( std::move( e ) );
    m_selected = (int) m_entries.size() - 1;
    selectEntry( m_selected );
    refresh();
}


void DIALOG_PANELIZE::removeBoard()
{
    if( m_selected <= 0 || m_selected >= (int) m_entries.size() )
        return;   // the open board stays

    m_entries.erase( m_entries.begin() + m_selected );
    m_selected = 0;
    selectEntry( 0 );
    refresh();
}


void DIALOG_PANELIZE::refresh()
{
    std::vector<PANEL_SOURCE> sources;

    for( const ENTRY& e : m_entries )
    {
        PANEL_SOURCE s;
        s.board = e.board ? e.board.get() : m_frame->GetBoard();
        s.name = e.name;
        s.nx = e.nx;
        s.ny = e.ny;
        s.yinyang = e.yinyang;
        sources.push_back( s );
    }

    m_checks->DeleteAllItems();

    try
    {
        PANEL_RESULT r = Panelize( sources, PanelOptionsFromJson( options() ) );
        m_result = PanelReportJson( r, sources );
        m_result["preview"] = PanelPreviewJson( r.panel.get() );
        m_text = BoardText( r.panel.get() );
    }
    catch( const ANALYSIS_ERROR& e )
    {
        m_result = json::object();
        m_text.clear();
        m_summary->SetLabel( u8( e.what() ) );
        fillBoards();
        m_preview->Refresh();
        return;
    }

    wxString s = wxString::Format( _( "%d boards on a %s x %s mm panel" ), m_result["boards"].get<int>(),
                                   u8( Num( m_result["width"].get<double>(), 2 ) ),
                                   u8( Num( m_result["height"].get<double>(), 2 ) ) );

    if( m_result["tabs"].get<int>() )
        s << wxString::Format( _( ", %d tabs" ), m_result["tabs"].get<int>() );

    if( m_result["holes"].get<int>() )
        s << wxString::Format( _( ", %d mouse bite holes" ), m_result["holes"].get<int>() );

    if( m_result["vscores"].get<int>() )
        s << wxString::Format( _( ", %d V-score lines" ), m_result["vscores"].get<int>() );

    s << wxString::Format( _( ".  %d errors, %d warnings." ), m_result["errors"].get<int>(),
                           m_result["check_warnings"].get<int>() + (int) m_result["warnings"].size() );
    m_summary->SetLabel( s );
    m_summary->Wrap( m_preview->GetSize().x );

    long row = 0;

    for( const json& c : m_result["checks"] )
    {
        long i = m_checks->InsertItem( row++, c["severity"] == "error" ? _( "Error" ) : _( "Warning" ) );
        m_checks->SetItem( i, 1, c["board"].get<int>() ? wxString::Format( wxS( "%d" ), c["board"].get<int>() )
                                                       : wxString( wxS( "" ) ) );
        m_checks->SetItem( i, 2, u8( c["text"].get<std::string>() ) );
    }

    for( const json& w : m_result["warnings"] )
    {
        long i = m_checks->InsertItem( row++, _( "Note" ) );
        m_checks->SetItem( i, 2, u8( w.get<std::string>() ) );
    }

    fillBoards();
    m_preview->Refresh();
}


void DIALOG_PANELIZE::paintPreview()
{
    wxAutoBufferedPaintDC dc( m_preview );
    wxColour              bg = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW );
    wxColour              fg = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT );
    bool                  dark = bg.Red() + bg.Green() + bg.Blue() < 384;

    dc.SetBackground( wxBrush( dark ? wxColour( 0, 16, 35 ) : wxColour( 245, 244, 239 ) ) );
    dc.Clear();

    if( !m_result.contains( "preview" ) )
        return;

    const json& pv = m_result["preview"];
    double      x0 = pv["box"][0], y0 = pv["box"][1], x1 = pv["box"][2], y1 = pv["box"][3];
    wxSize      sz = m_preview->GetClientSize();
    double      m = 12;

    if( !( x1 > x0 && y1 > y0 ) )
        return;

    double k = std::min( ( sz.x - 2 * m ) / ( x1 - x0 ), ( sz.y - 2 * m ) / ( y1 - y0 ) );
    double ox = ( sz.x - ( x1 - x0 ) * k ) / 2, oy = ( sz.y - ( y1 - y0 ) * k ) / 2;
    auto   P = [&]( double x, double y ) { return wxPoint( (int) std::lround( ox + ( x - x0 ) * k ), (int) std::lround( oy + ( y - y0 ) * k ) ); };

    // the copies, shaded, with their numbers
    dc.SetPen( *wxTRANSPARENT_PEN );
    dc.SetBrush( wxBrush( dark ? wxColour( 20, 60, 40 ) : wxColour( 214, 228, 214 ) ) );
    dc.SetTextForeground( dark ? wxColour( 200, 210, 200 ) : wxColour( 60, 70, 60 ) );

    for( const json& c : m_result["copies"] )
    {
        wxPoint a = P( c["box"][0], c["box"][1] ), b = P( c["box"][2], c["box"][3] );
        dc.DrawRectangle( wxRect( a, b ) );
        wxString t = wxString::Format( wxS( "%d" ), c["n"].get<int>() );

        if( c["rotated"].get<bool>() )
            t << wxS( " ↻" );

        dc.DrawText( t, a + wxPoint( 3, 2 ) );
    }

    wxPen edge( dark ? wxColour( 208, 210, 205 ) : wxColour( 40, 40, 40 ), 1 );
    wxPen score( wxColour( 122, 161, 255 ), 1, wxPENSTYLE_SHORT_DASH );

    for( const json& l : pv["lines"] )
    {
        dc.SetPen( l[4] == "Edge.Cuts" ? edge : score );
        dc.DrawLine( P( l[0], l[1] ), P( l[2], l[3] ) );
    }

    dc.SetPen( *wxTRANSPARENT_PEN );
    dc.SetBrush( wxBrush( fg ) );

    for( const json& h : pv["holes"] )
    {
        wxPoint c = P( h[0], h[1] );
        dc.DrawCircle( c, std::max( 1, (int) std::lround( h[2].get<double>() * k ) ) );
    }
}


void DIALOG_PANELIZE::savePanel()
{
    if( m_text.empty() )
    {
        wxMessageBox( _( "There is no panel to save: see the message under the preview." ), _( "Panelize" ),
                      wxOK | wxICON_INFORMATION, this );
        return;
    }

    if( m_result.value( "errors", 0 ) > 0
        && wxMessageBox( _( "The panel has errors in its checks. Save it anyway?" ), _( "Panelize" ),
                         wxYES_NO | wxICON_WARNING, this ) != wxYES )
    {
        return;
    }

    wxFileName  here( m_frame->GetBoard()->GetFileName() );
    wxString    name = m_name->GetValue().Trim();

    if( name.IsEmpty() )
        name = here.GetName() + wxS( "-panel" );

    wxFileDialog dlg( this, _( "Save Panel As" ), here.GetPath(), name + wxS( ".kicad_pcb" ),
                      _( "KiCad boards (*.kicad_pcb)|*.kicad_pcb" ), wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

    if( dlg.ShowModal() != wxID_OK )
        return;

    wxFFile f( dlg.GetPath(), wxS( "wb" ) );

    if( !f.IsOpened() || !f.Write( m_text.data(), m_text.size() ) )
    {
        wxMessageBox( _( "The panel could not be written." ), _( "Panelize" ), wxOK | wxICON_ERROR, this );
        return;
    }

    f.Close();
    m_frame->ShowInfoBarMsg( wxString::Format( _( "Saved the panel as %s. Open it to plot its Gerbers." ),
                                               wxFileName( dlg.GetPath() ).GetFullName() ) );
}
