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

#include <dialogs/panel_setup_diff_pairs.h>

#include <set>

#include <wx/sizer.h>
#include <wx/stattext.h>

#include <bitmaps.h>
#include <confirm.h>
#include <grid_tricks.h>
#include <project/net_settings.h>
#include <widgets/std_bitmap_button.h>
#include <widgets/wx_grid.h>


PANEL_SETUP_DIFF_PAIRS::PANEL_SETUP_DIFF_PAIRS( wxWindow* aParent, std::shared_ptr<NET_SETTINGS> aSettings ) :
        wxPanel( aParent ),
        m_settings( std::move( aSettings ) )
{
    wxBoxSizer* mainSizer = new wxBoxSizer( wxVERTICAL );

    wxStaticText* note = new wxStaticText( this, wxID_ANY,
                                           _( "Nets listed here are differential pairs whatever they are named.  "
                                              "Other nets pair by their suffix (_P/_N, +/-)." ) );
    mainSizer->Add( note, 0, wxALL, 5 );

    m_grid = new WX_GRID( this, wxID_ANY );
    m_grid->CreateGrid( 0, 3 );
    m_grid->SetColLabelValue( COL_NAME, _( "Pair Name" ) );
    m_grid->SetColLabelValue( COL_POSITIVE, _( "Positive Net" ) );
    m_grid->SetColLabelValue( COL_NEGATIVE, _( "Negative Net" ) );
    m_grid->SetRowLabelSize( 0 );
    m_grid->SetColSize( COL_NAME, 180 );
    m_grid->SetColSize( COL_POSITIVE, 240 );
    m_grid->SetColSize( COL_NEGATIVE, 240 );
    m_grid->SetSelectionMode( wxGrid::wxGridSelectRows );
    m_grid->PushEventHandler( new GRID_TRICKS( m_grid ) );
    mainSizer->Add( m_grid, 1, wxEXPAND | wxLEFT | wxRIGHT, 5 );

    wxBoxSizer* buttons = new wxBoxSizer( wxHORIZONTAL );

    m_addButton = new STD_BITMAP_BUTTON( this, wxID_ANY, wxNullBitmap );
    m_addButton->SetBitmap( KiBitmapBundle( BITMAPS::small_plus ) );
    m_addButton->SetToolTip( _( "Add a differential pair" ) );
    buttons->Add( m_addButton, 0, wxRIGHT, 5 );

    m_removeButton = new STD_BITMAP_BUTTON( this, wxID_ANY, wxNullBitmap );
    m_removeButton->SetBitmap( KiBitmapBundle( BITMAPS::small_trash ) );
    m_removeButton->SetToolTip( _( "Remove the selected differential pairs" ) );
    buttons->Add( m_removeButton, 0, 0, 5 );

    mainSizer->Add( buttons, 0, wxALL, 5 );
    SetSizer( mainSizer );
    Layout();

    m_addButton->Bind( wxEVT_BUTTON,
                       [this]( wxCommandEvent& )
                       {
                           m_grid->OnAddRow(
                                   [this]() -> std::pair<int, int>
                                   {
                                       m_grid->AppendRows( 1 );
                                       return { m_grid->GetNumberRows() - 1, COL_NAME };
                                   } );
                       } );

    m_removeButton->Bind( wxEVT_BUTTON,
                          [this]( wxCommandEvent& )
                          {
                              m_grid->OnDeleteRows(
                                      [this]( int aRow )
                                      {
                                          m_grid->DeleteRows( aRow, 1 );
                                      } );
                          } );
}


PANEL_SETUP_DIFF_PAIRS::~PANEL_SETUP_DIFF_PAIRS()
{
    // Delete the GRID_TRICKS
    m_grid->PopEventHandler( true );
}


void PANEL_SETUP_DIFF_PAIRS::load( const NET_SETTINGS& aSettings )
{
    if( m_grid->GetNumberRows() )
        m_grid->DeleteRows( 0, m_grid->GetNumberRows() );

    for( const EXPLICIT_DIFF_PAIR& pair : aSettings.GetExplicitDiffPairs() )
    {
        int row = m_grid->GetNumberRows();

        m_grid->AppendRows( 1 );
        m_grid->SetCellValue( row, COL_NAME, pair.name );
        m_grid->SetCellValue( row, COL_POSITIVE, pair.positive );
        m_grid->SetCellValue( row, COL_NEGATIVE, pair.negative );
    }
}


bool PANEL_SETUP_DIFF_PAIRS::TransferDataToWindow()
{
    load( *m_settings );
    return true;
}


bool PANEL_SETUP_DIFF_PAIRS::Validate()
{
    if( !m_grid->CommitPendingChanges() )
        return false;

    std::set<wxString> nets;

    for( int row = 0; row < m_grid->GetNumberRows(); ++row )
    {
        wxString positive = m_grid->GetCellValue( row, COL_POSITIVE ).Trim().Trim( false );
        wxString negative = m_grid->GetCellValue( row, COL_NEGATIVE ).Trim().Trim( false );
        wxString error;

        if( positive.IsEmpty() || negative.IsEmpty() )
            error = _( "A differential pair needs a positive and a negative net." );
        else if( positive == negative )
            error = _( "The two nets of a differential pair must differ." );
        else if( !nets.insert( positive ).second || !nets.insert( negative ).second )
            error = _( "A net can be in one differential pair only." );

        if( !error.IsEmpty() )
        {
            DisplayErrorMessage( wxGetTopLevelParent( this ), error );
            m_grid->SetGridCursor( row, positive.IsEmpty() ? COL_POSITIVE : COL_NEGATIVE );
            return false;
        }
    }

    return true;
}


bool PANEL_SETUP_DIFF_PAIRS::TransferDataFromWindow()
{
    if( !Validate() )
        return false;

    std::vector<EXPLICIT_DIFF_PAIR> pairs;

    for( int row = 0; row < m_grid->GetNumberRows(); ++row )
    {
        EXPLICIT_DIFF_PAIR pair;

        pair.name = m_grid->GetCellValue( row, COL_NAME ).Trim().Trim( false );
        pair.positive = m_grid->GetCellValue( row, COL_POSITIVE ).Trim().Trim( false );
        pair.negative = m_grid->GetCellValue( row, COL_NEGATIVE ).Trim().Trim( false );
        pairs.push_back( pair );
    }

    m_settings->SetExplicitDiffPairs( pairs );
    return true;
}


void PANEL_SETUP_DIFF_PAIRS::ImportSettingsFrom( const std::shared_ptr<NET_SETTINGS>& aSettings )
{
    if( aSettings )
        load( *aSettings );
}
