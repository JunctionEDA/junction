/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2009 Wayne Stambaugh <stambaughw@verizon.net>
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

#include <pgm_base.h>
#include <widgets/ui_common.h>
#include <settings/settings_manager.h>
#include <symbol_editor/symbol_editor_settings.h>
#include "panel_sym_editing_options.h"

#include <wx/checkbox.h>
#include <wx/sizer.h>
#include <wx/spinctrl.h>
#include <wx/stattext.h>


#define MIN_GRID 25

PANEL_SYM_EDITING_OPTIONS::PANEL_SYM_EDITING_OPTIONS( wxWindow* aWindow,
                                                      UNITS_PROVIDER* aUnitsProvider,
                                                      wxWindow* aEventSource ) :
        PANEL_SYM_EDITING_OPTIONS_BASE( aWindow ),
        m_lineWidth( aUnitsProvider, aEventSource, m_lineWidthLabel, m_lineWidthCtrl,
                     m_lineWidthUnits ),
        m_textSize( aUnitsProvider, aEventSource, m_textSizeLabel, m_textSizeCtrl,
                    m_textSizeUnits ),
        m_pinLength( aUnitsProvider, aEventSource, m_pinLengthLabel, m_pinLengthCtrl,
                     m_pinLengthUnits ),
        m_pinNameSize( aUnitsProvider, aEventSource ,m_pinNameSizeLabel, m_pinNameSizeCtrl,
                       m_pinNameSizeUnits ),
        m_pinNumberSize( aUnitsProvider, aEventSource, m_pinNumSizeLabel, m_pinNumSizeCtrl,
                         m_pinNumSizeUnits ),
        m_pinPitch( aUnitsProvider, aEventSource, m_pinPitchLabel, m_pinPitchCtrl, m_pinPitchUnits )
{
    m_widthHelpText->SetFont( KIUI::GetInfoFont( this ).Italic() );

    // Junction: the automatic split (symbol_split_units.h), under the other general editing option
    wxBoxSizer* row = new wxBoxSizer( wxHORIZONTAL );
    m_autoSplit = new wxCheckBox( this, wxID_ANY, _( "Split imported symbols with more than" ) );
    m_autoSplit->SetToolTip( _( "Vendor parts, imported symbols and symbols made from a datasheet or a pinout are "
                                "redrawn as units by function (data, address, ports, power, ground) when they have "
                                "more pins than this.  Symbols already in a library never change on their own." ) );
    row->Add( m_autoSplit, 0, wxALIGN_CENTER_VERTICAL );
    m_autoSplitPins = new wxSpinCtrl( this, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize,
                                      wxSP_ARROW_KEYS, 8, 2000, 64 );
    row->Add( m_autoSplitPins, 0, wxALIGN_CENTER_VERTICAL | wxLEFT | wxRIGHT, 5 );
    row->Add( new wxStaticText( this, wxID_ANY, _( "pins into units" ) ), 0, wxALIGN_CENTER_VERTICAL );

    wxSizer* column = m_dragPinsWithEdges->GetContainingSizer();
    int      index = 0;

    for( wxSizerItem* item : column->GetChildren() )
    {
        index++;

        if( item->GetWindow() == m_dragPinsWithEdges )
            break;
    }

    column->Insert( index, row, 0, wxALL, 5 );
    m_autoSplit->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { m_autoSplitPins->Enable( m_autoSplit->GetValue() ); } );
}


void PANEL_SYM_EDITING_OPTIONS::loadSymEditorSettings( SYMBOL_EDITOR_SETTINGS* aCfg )
{
    m_lineWidth.SetValue( schIUScale.MilsToIU( aCfg->m_Defaults.line_width ) );
    m_textSize.SetValue( schIUScale.MilsToIU( aCfg->m_Defaults.text_size ) );
    m_pinLength.SetValue( schIUScale.MilsToIU( aCfg->m_Defaults.pin_length ) );
    m_pinNumberSize.SetValue( schIUScale.MilsToIU( aCfg->m_Defaults.pin_num_size ) );
    m_pinNameSize.SetValue( schIUScale.MilsToIU( aCfg->m_Defaults.pin_name_size ) );
    m_pinPitch.SetValue( schIUScale.MilsToIU( aCfg->m_Repeat.pin_step ) );
    m_spinRepeatLabel->SetValue( aCfg->m_Repeat.label_delta );
    m_dragPinsWithEdges->SetValue( aCfg->m_dragPinsAlongWithEdges );
    m_autoSplit->SetValue( aCfg->m_AutoSplitUnits );
    m_autoSplitPins->SetValue( aCfg->m_AutoSplitPins );
    m_autoSplitPins->Enable( aCfg->m_AutoSplitUnits );
}


bool PANEL_SYM_EDITING_OPTIONS::TransferDataToWindow()
{
    loadSymEditorSettings( GetAppSettings<SYMBOL_EDITOR_SETTINGS>( "symbol_editor" ) );
    return true;
}


bool PANEL_SYM_EDITING_OPTIONS::TransferDataFromWindow()
{
    if( SYMBOL_EDITOR_SETTINGS* cfg = GetAppSettings<SYMBOL_EDITOR_SETTINGS>( "symbol_editor" ) )
    {
        cfg->m_Defaults.line_width = schIUScale.IUToMils( m_lineWidth.GetIntValue() );
        cfg->m_Defaults.text_size = schIUScale.IUToMils( m_textSize.GetIntValue() );
        cfg->m_Defaults.pin_length = schIUScale.IUToMils( m_pinLength.GetIntValue() );
        cfg->m_Defaults.pin_num_size = schIUScale.IUToMils( m_pinNumberSize.GetIntValue() );
        cfg->m_Defaults.pin_name_size = schIUScale.IUToMils( m_pinNameSize.GetIntValue() );
        cfg->m_Repeat.label_delta = m_spinRepeatLabel->GetValue();
        cfg->m_Repeat.pin_step = schIUScale.IUToMils( m_pinPitch.GetIntValue() );
        cfg->m_dragPinsAlongWithEdges = m_dragPinsWithEdges->GetValue();
        cfg->m_AutoSplitUnits = m_autoSplit->GetValue();
        cfg->m_AutoSplitPins = m_autoSplitPins->GetValue();

        // Force pin_step to a grid multiple
        cfg->m_Repeat.pin_step = KiROUND( double( cfg->m_Repeat.pin_step ) / MIN_GRID ) * MIN_GRID;
    }

    return true;
}


void PANEL_SYM_EDITING_OPTIONS::onKillFocusPinPitch( wxFocusEvent& aEvent )
{
    int pitch_mils = schIUScale.IUToMils( m_pinPitch.GetIntValue() );

    // Force pin_step to a grid multiple
    pitch_mils = KiROUND( double( pitch_mils ) / MIN_GRID ) * MIN_GRID;

    m_pinPitch.SetValue( schIUScale.MilsToIU( pitch_mils ) );

    aEvent.Skip();
}


void PANEL_SYM_EDITING_OPTIONS::ResetPanel()
{
    SYMBOL_EDITOR_SETTINGS cfg;
    cfg.Load();                     // Loading without a file will init to defaults

    loadSymEditorSettings( &cfg );
}


