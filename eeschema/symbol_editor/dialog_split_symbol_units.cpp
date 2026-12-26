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

// Edit > Split into Units...: the dialog in front of SplitSymbolIntoUnits (symbol_split_units.h).  It shows the
// units the split makes, with a preview of the one picked, and the symbol is changed as one undoable edit.

#include <symbol_editor/dialog_split_symbol_units.h>

#include <lib_symbol.h>
#include <symbol_edit_frame.h>
#include <widgets/symbol_preview_widget.h>
#include <widgets/wx_panel.h>

#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/listctrl.h>
#include <wx/sizer.h>
#include <wx/spinctrl.h>
#include <wx/stattext.h>


DIALOG_SPLIT_SYMBOL_UNITS::DIALOG_SPLIT_SYMBOL_UNITS( SYMBOL_EDIT_FRAME* aParent, const LIB_SYMBOL* aSymbol ) :
        DIALOG_SHIM( aParent, wxID_ANY, _( "Split Symbol into Units" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_symbol( aSymbol )
{
    wxBoxSizer* main = new wxBoxSizer( wxVERTICAL );

    wxStaticText* intro = new wxStaticText(
            this, wxID_ANY,
            _( "The pins are shared out into units by what they do: memory data and command/address, FPGA banks, "
               "ports, buses and control, then power, ground and unconnected pins.  Every pin keeps its number, name, "
               "type and alternate functions." ) );
    intro->Wrap( FromDIP( 640 ) );
    main->Add( intro, 0, wxALL | wxEXPAND, 10 );

    wxBoxSizer* options = new wxBoxSizer( wxHORIZONTAL );
    options->Add( new wxStaticText( this, wxID_ANY, _( "Most pins in one unit:" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 5 );
    m_maxPins = new wxSpinCtrl( this, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize, wxSP_ARROW_KEYS, 8, 400, 64 );
    options->Add( m_maxPins, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 20 );
    m_stackPower = new wxCheckBox( this, wxID_ANY, _( "Stack supply and ground pins of the same name" ) );
    options->Add( m_stackPower, 0, wxALIGN_CENTER_VERTICAL );
    main->Add( options, 0, wxLEFT | wxRIGHT | wxBOTTOM | wxEXPAND, 10 );

    wxBoxSizer* body = new wxBoxSizer( wxHORIZONTAL );
    m_units = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, FromDIP( wxSize( 260, 360 ) ),
                              wxLC_REPORT | wxLC_SINGLE_SEL );
    m_units->AppendColumn( _( "Unit" ), wxLIST_FORMAT_LEFT, FromDIP( 50 ) );
    m_units->AppendColumn( _( "Name" ), wxLIST_FORMAT_LEFT, FromDIP( 140 ) );
    m_units->AppendColumn( _( "Pins" ), wxLIST_FORMAT_RIGHT, FromDIP( 50 ) );
    body->Add( m_units, 0, wxEXPAND | wxRIGHT, 10 );

    WX_PANEL* frame = new WX_PANEL( this );
    frame->SetBorders( true, true, true, true );
    frame->SetBorderColor( KIGFX::COLOR4D::BLACK );
    wxBoxSizer* frameSizer = new wxBoxSizer( wxVERTICAL );
    m_preview = new SYMBOL_PREVIEW_WIDGET( frame, &aParent->Kiway(), true, aParent->GetCanvas()->GetBackend() );
    m_preview->SetMinSize( FromDIP( wxSize( 420, 360 ) ) );
    frameSizer->Add( m_preview, 1, wxEXPAND | wxALL, 1 );
    frame->SetSizer( frameSizer );
    body->Add( frame, 1, wxEXPAND );
    main->Add( body, 1, wxLEFT | wxRIGHT | wxEXPAND, 10 );

    m_notes = new wxStaticText( this, wxID_ANY, wxEmptyString );
    main->Add( m_notes, 0, wxALL | wxEXPAND, 10 );

    m_sdbSizer = new wxStdDialogButtonSizer();
    m_sdbSizer->AddButton( new wxButton( this, wxID_OK ) );
    m_sdbSizer->AddButton( new wxButton( this, wxID_CANCEL ) );
    m_sdbSizer->Realize();
    main->Add( m_sdbSizer, 0, wxALL | wxEXPAND, 5 );

    SetSizer( main );
    SetupStandardButtons( { { wxID_OK, _( "Split" ) } } );

    m_maxPins->Bind( wxEVT_SPINCTRL, [this]( wxSpinEvent& ) { rebuild(); } );
    m_maxPins->Bind( wxEVT_TEXT, [this]( wxCommandEvent& ) { rebuild(); } );
    m_stackPower->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { rebuild(); } );
    m_units->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& e ) { showUnit( (int) e.GetIndex() + 1 ); } );

    rebuild();
    finishDialogSettings();
}


DIALOG_SPLIT_SYMBOL_UNITS::~DIALOG_SPLIT_SYMBOL_UNITS()
{
    // the preview draws the split symbol: it goes before the symbol does
    m_preview->DisplayPart( nullptr, 1 );
}


void DIALOG_SPLIT_SYMBOL_UNITS::rebuild()
{
    SYMBOL_SPLIT_OPTIONS options;
    options.maxPins = m_maxPins->GetValue();
    options.stackPower = m_stackPower->GetValue();

    m_preview->DisplayPart( nullptr, 1 );
    m_result = SplitSymbolIntoUnits( *m_symbol, options );
    m_units->DeleteAllItems();

    for( size_t u = 0; u < m_result.units.size(); u++ )
    {
        long row = m_units->InsertItem( (long) u, LIB_SYMBOL::LetterSubReference( (int) u + 1, 'A' ) );
        m_units->SetItem( row, 1, m_result.units[u].name );
        m_units->SetItem( row, 2, wxString::Format( wxS( "%d" ), m_result.units[u].pins ) );
    }

    wxString notes;

    if( !m_result.symbol )
        notes = m_result.error;

    for( const wxString& n : m_result.notes )
        notes += ( notes.IsEmpty() ? wxString() : wxString( wxS( "\n" ) ) ) + n;

    m_notes->SetLabel( notes );
    m_notes->Wrap( FromDIP( 680 ) );

    if( wxWindow* ok = FindWindow( wxID_OK ) )
        ok->Enable( !!m_result.symbol );

    if( m_result.symbol )
    {
        m_units->SetItemState( 0, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );
        showUnit( 1 );
    }
    else
    {
        m_preview->SetStatusText( m_result.error );
    }

    Layout();
}


void DIALOG_SPLIT_SYMBOL_UNITS::showUnit( int aUnit )
{
    if( m_result.symbol )
        m_preview->DisplayPart( m_result.symbol.get(), aUnit );
}
