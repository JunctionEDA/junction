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

#include "dialog_body_clearance.h"
#include "constraint_model.h"   // JsNum

#include <algorithm>
#include <cmath>

#include <board.h>
#include <footprint.h>
#include <pcb_edit_frame.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <tools/pcb_selection_tool.h>
#include <wx/button.h>
#include <wx/dcbuffer.h>
#include <wx/graphics.h>
#include <wx/listctrl.h>
#include <wx/notebook.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/spinctrl.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>

using namespace ANALYSIS;

DIALOG_BODY_CLEARANCE* DIALOG_BODY_CLEARANCE::s_open = nullptr;

namespace
{
wxString u8( const std::string& s ) { return wxString::FromUTF8( s ); }
}


void DIALOG_BODY_CLEARANCE::Open( PCB_EDIT_FRAME* aFrame )
{
    if( s_open )
    {
        s_open->run();
        s_open->Raise();
        return;
    }

    s_open = new DIALOG_BODY_CLEARANCE( aFrame );
    s_open->Show( true );
}


DIALOG_BODY_CLEARANCE::~DIALOG_BODY_CLEARANCE()
{
    if( s_open == this )
        s_open = nullptr;
}


DIALOG_BODY_CLEARANCE::DIALOG_BODY_CLEARANCE( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "3D Body Clearance" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );
    m_book = new wxNotebook( this, wxID_ANY );

    // ---- Clearance
    wxPanel*    page = new wxPanel( m_book );
    wxBoxSizer* col = new wxBoxSizer( wxVERTICAL );
    wxBoxSizer* row = new wxBoxSizer( wxHORIZONTAL );
    row->Add( new wxStaticText( page, wxID_ANY, _( "Clearance:" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    m_clearance = new wxTextCtrl( page, wxID_ANY, wxS( "0.25" ), wxDefaultPosition, FromDIP( wxSize( 80, -1 ) ),
                                  wxTE_PROCESS_ENTER );
    row->Add( m_clearance, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    row->Add( new wxStaticText( page, wxID_ANY, _( "mm" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 12 );
    wxButton* again = new wxButton( page, wxID_ANY, _( "Check Again" ) );
    row->Add( again, 0, wxALIGN_CENTER_VERTICAL );
    col->Add( row, 0, wxALL, 8 );

    m_status = new wxStaticText( page, wxID_ANY, wxEmptyString );
    m_status->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    col->Add( m_status, 0, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    m_list = new wxListCtrl( page, wxID_ANY, wxDefaultPosition, FromDIP( wxSize( 820, 340 ) ),
                             wxLC_REPORT | wxLC_SINGLE_SEL );
    m_list->AppendColumn( wxEmptyString, wxLIST_FORMAT_LEFT, FromDIP( 80 ) );
    m_list->AppendColumn( _( "Side" ), wxLIST_FORMAT_LEFT, FromDIP( 60 ) );
    m_list->AppendColumn( _( "Parts" ), wxLIST_FORMAT_LEFT, FromDIP( 100 ) );
    m_list->AppendColumn( _( "Gap" ), wxLIST_FORMAT_LEFT, FromDIP( 90 ) );
    m_list->AppendColumn( _( "Message" ), wxLIST_FORMAT_LEFT, FromDIP( 500 ) );
    col->Add( m_list, 1, wxEXPAND | wxALL, 8 );
    page->SetSizer( col );
    m_book->AddPage( page, _( "Clearance" ) );

    // ---- Folded View
    wxPanel*    fpage = new wxPanel( m_book );
    wxBoxSizer* fcol = new wxBoxSizer( wxVERTICAL );
    wxBoxSizer* frow = new wxBoxSizer( wxHORIZONTAL );
    frow->Add( new wxStaticText( fpage, wxID_ANY, _( "Turn:" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    m_yaw = new wxSpinCtrl( fpage, wxID_ANY, wxEmptyString, wxDefaultPosition, FromDIP( wxSize( 110, -1 ) ),
                            wxSP_ARROW_KEYS | wxSP_WRAP, -180, 180, -35 );
    m_yaw->SetIncrement( 15 );
    frow->Add( m_yaw, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 2 );
    frow->Add( new wxStaticText( fpage, wxID_ANY, wxS( "°" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 16 );
    frow->Add( new wxStaticText( fpage, wxID_ANY, _( "Tilt:" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 4 );
    m_pitch = new wxSpinCtrl( fpage, wxID_ANY, wxEmptyString, wxDefaultPosition, FromDIP( wxSize( 110, -1 ) ),
                              wxSP_ARROW_KEYS, -90, 90, 35 );
    m_pitch->SetIncrement( 15 );
    frow->Add( m_pitch, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 2 );
    frow->Add( new wxStaticText( fpage, wxID_ANY, wxS( "°" ) ), 0, wxALIGN_CENTER_VERTICAL );
    fcol->Add( frow, 0, wxALL, 8 );

    m_picture = new wxPanel( fpage, wxID_ANY, wxDefaultPosition, FromDIP( wxSize( 760, 380 ) ),
                             wxBORDER_SIMPLE | wxFULL_REPAINT_ON_RESIZE );
    m_picture->SetBackgroundStyle( wxBG_STYLE_PAINT );
    fcol->Add( m_picture, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );
    m_foldNote = new wxStaticText( fpage, wxID_ANY, wxEmptyString );
    m_foldNote->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    fcol->Add( m_foldNote, 0, wxEXPAND | wxALL, 8 );
    fpage->SetSizer( fcol );
    m_book->AddPage( fpage, _( "Folded View" ) );

    outer->Add( m_book, 1, wxEXPAND | wxALL, 8 );

    wxStdDialogButtonSizer* sdb = new wxStdDialogButtonSizer();
    wxButton*               close = new wxButton( this, wxID_CANCEL, _( "Close" ) );
    sdb->AddButton( close );
    sdb->Realize();
    outer->Add( sdb, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    m_clearance->Bind( wxEVT_TEXT_ENTER, [this]( wxCommandEvent& ) { run(); } );
    m_clearance->Bind( wxEVT_KILL_FOCUS,
                       [this]( wxFocusEvent& aEvent )
                       {
                           run();
                           aEvent.Skip();
                       } );
    again->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { run(); } );
    m_yaw->Bind( wxEVT_SPINCTRL, [this]( wxSpinEvent& ) { m_picture->Refresh(); } );
    m_pitch->Bind( wxEVT_SPINCTRL, [this]( wxSpinEvent& ) { m_picture->Refresh(); } );
    m_picture->Bind( wxEVT_PAINT,
                     [this]( wxPaintEvent& )
                     {
                         wxAutoBufferedPaintDC dc( m_picture );
                         drawFolded( dc );
                     } );

    m_list->Bind( wxEVT_LIST_ITEM_SELECTED,
                  [this]( wxListEvent& aEvent )
                  {
                      long i = aEvent.GetIndex();

                      if( i < 0 || i >= (long) m_all.size() )
                          return;

                      const BODY_CLASH& c = m_all[i];
                      EDA_ITEMS         items;

                      for( const std::string& id : { c.ids[0], c.ids[1] } )
                      {
                          BOARD_ITEM* it = m_frame->GetBoard()->ResolveItem( KIID( id ), true );

                          if( it && std::find( items.begin(), items.end(), it ) == items.end() )
                              items.push_back( it );
                      }

                      m_frame->GetToolManager()->RunAction( ACTIONS::selectionClear );

                      if( !items.empty() )
                          m_frame->GetToolManager()->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );

                      // centre on the first part, as the web does
                      for( const BODY_PART& p : m_parts )
                      {
                          if( p.id == c.ids[0] )
                          {
                              m_frame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( p.x ), pcbIUScale.mmToIU( p.y ) ) );
                              break;
                          }
                      }
                  } );

    auto finish = [this]()
    {
        brighten( false );
        Destroy();
    };
    close->Bind( wxEVT_BUTTON, [finish]( wxCommandEvent& ) { finish(); } );
    Bind( wxEVT_CLOSE_WINDOW, [finish]( wxCloseEvent& ) { finish(); } );

    SetSizerAndFit( outer );
    Centre();
    run();
}


void DIALOG_BODY_CLEARANCE::brighten( bool aOn )
{
    PCB_SELECTION_TOOL* sel = m_frame->GetToolManager()->GetTool<PCB_SELECTION_TOOL>();
    BOARD*              board = m_frame->GetBoard();

    if( !sel || !board )
        return;

    for( const KIID& id : m_lit )
    {
        if( BOARD_ITEM* it = board->ResolveItem( id, true ) )
            sel->UnbrightenItem( it );
    }

    m_lit.clear();

    if( aOn )
    {
        for( const BODY_CLASH& c : m_all )
        {
            for( const std::string& id : { c.ids[0], c.ids[1] } )
            {
                KIID k( id );

                if( m_lit.count( k ) )
                    continue;

                if( BOARD_ITEM* it = board->ResolveItem( k, true ) )
                {
                    sel->BrightenItem( it );
                    m_lit.insert( k );
                }
            }
        }
    }

    m_frame->GetCanvas()->Refresh();
}


void DIALOG_BODY_CLEARANCE::run()
{
    BOARD* board = m_frame->GetBoard();

    if( !board )
        return;

    double clearance = 0.25;
    double v;

    if( m_clearance->GetValue().ToCDouble( &v ) && v >= 0 )
        clearance = v;

    brighten( false );
    double thick = BoardThicknessMm( board );
    m_parts = BodyParts( board, thick );
    std::vector<BEND_AREA> bends = BoardBends( board );
    m_fold.reset();

    if( !bends.empty() )
        m_fold = FoldModel( board, bends, thick );

    std::vector<BODY_CLASH> flat = BodyClearance( m_parts, clearance );
    m_folded = m_fold ? FoldedClashes( *m_fold, m_parts, clearance ) : std::vector<BODY_CLASH>();
    m_all = flat;
    m_all.insert( m_all.end(), m_folded.begin(), m_folded.end() );

    int collisions = 0, under = 0, est = 0;

    for( const BODY_CLASH& c : m_all )
        ( c.kind == "collision" ? collisions : under )++;

    for( const BODY_PART& p : m_parts )
        est += p.source == "estimate";

    wxString status = wxString::Format( _( "%d part bodies: %d collisions, %d under the clearance" ),
                                        (int) m_parts.size(), collisions, under );

    if( m_fold )
        status += _( " (flat and folded)" );

    if( est )
        status += wxString::Format( _( ". %d heights are estimated from the courtyard; a Height field or a 3D model "
                                       "makes them exact." ),
                                    est );
    else
        status += wxS( "." );

    m_status->SetLabel( status );
    m_status->Wrap( FromDIP( 800 ) );

    m_list->DeleteAllItems();

    for( size_t i = 0; i < m_all.size(); i++ )
    {
        const BODY_CLASH& c = m_all[i];
        long              r = m_list->InsertItem( (long) i, c.kind == "collision" ? _( "Collision" ) : _( "Clearance" ) );
        m_list->SetItem( r, 1, c.side == "folded" ? _( "Folded" ) : c.side == "bottom" ? _( "Bottom" ) : _( "Top" ) );
        m_list->SetItem( r, 2, u8( c.a + ( c.b == "board" ? "" : " / " + c.b ) ) );
        m_list->SetItem( r, 3, u8( ANALYSIS::CM::JsNum( c.gap ) ) + wxS( " mm" ) );
        m_list->SetItem( r, 4, u8( c.text ) );
        m_list->SetItemTextColour( r, c.kind == "collision" ? wxColour( 210, 60, 60 ) : wxColour( 200, 140, 20 ) );
    }

    if( m_all.empty() )
    {
        long r = m_list->InsertItem( 0, wxEmptyString );
        m_list->SetItem( r, 4, _( "No part body comes closer than the clearance." ) );
    }

    if( m_fold )
    {
        wxString note = wxString::Format( m_fold->bends.size() == 1 ? _( "%d bend; the largest rigid piece stays flat." )
                                                                    : _( "%d bends; the largest rigid piece stays flat." ),
                                          (int) m_fold->bends.size() );

        for( const std::string& w : m_fold->warnings )
            note += wxS( " " ) + u8( w );

        m_foldNote->SetLabel( note );
    }
    else
    {
        m_foldNote->SetLabel( wxEmptyString );
    }

    m_foldNote->Wrap( FromDIP( 760 ) );
    brighten( true );
    m_picture->Refresh();
    Layout();
}


void DIALOG_BODY_CLEARANCE::drawFolded( wxDC& aDC )
{
    wxSize sz = m_picture->GetClientSize();
    aDC.SetBackground( wxBrush( wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW ) ) );
    aDC.Clear();

    if( !m_fold )
    {
        aDC.SetTextForeground( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
        aDC.DrawText( _( "This board has no bend areas. Place > Rigid-Flex > Draw Bend Area marks where it folds." ),
                      FromDIP( 16 ), FromDIP( 16 ) );
        return;
    }

    const unsigned char board[3] = { 0x2f, 0x6b, 0x3a };
    std::vector<FOLD_FACE> faces = FoldedFaces( *m_fold, m_parts, m_yaw->GetValue(), m_pitch->GetValue(), m_folded,
                                                board );

    if( faces.empty() )
        return;

    double x0 = 1e300, y0 = 1e300, x1 = -1e300, y1 = -1e300;

    for( const FOLD_FACE& f : faces )
    {
        for( const auto& p : f.pts )
        {
            x0 = std::min( x0, p[0] );
            x1 = std::max( x1, p[0] );
            y0 = std::min( y0, p[1] );
            y1 = std::max( y1, p[1] );
        }
    }

    double pad = std::max( x1 - x0, y1 - y0 ) * 0.04;
    double w = x1 - x0 + 2 * pad, h = y1 - y0 + 2 * pad;
    double s = std::min( sz.x / w, sz.y / h );
    double ox = ( sz.x - w * s ) / 2 - ( x0 - pad ) * s, oy = ( sz.y - h * s ) / 2 - ( y0 - pad ) * s;

    std::unique_ptr<wxGraphicsContext> gc( wxGraphicsContext::CreateFromUnknownDC( aDC ) );

    if( !gc )
        return;

    gc->SetAntialiasMode( wxANTIALIAS_DEFAULT );

    for( const FOLD_FACE& f : faces )
    {
        wxGraphicsPath path = gc->CreatePath();

        for( size_t i = 0; i < f.pts.size(); i++ )
        {
            double px = ox + f.pts[i][0] * s, py = oy + f.pts[i][1] * s;

            if( i == 0 )
                path.MoveToPoint( px, py );
            else
                path.AddLineToPoint( px, py );
        }

        path.CloseSubpath();
        wxColour c( f.rgb[0], f.rgb[1], f.rgb[2] );
        gc->SetBrush( wxBrush( c ) );
        gc->SetPen( f.part ? wxPen( wxColour( 0, 0, 0, 90 ), 1 ) : wxPen( c, 1 ) );
        gc->DrawPath( path );
    }
}
