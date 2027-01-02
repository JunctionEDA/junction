/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2022 Andrew Lutsenko, anlutsenko at gmail dot com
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

#include "panel_packages_and_updates.h"

#include <pgm_base.h>
#include <settings/kicad_settings.h>
#include <settings/settings_manager.h>
#include <widgets/ui_common.h>
#include <engine_host/engine_host.h>
#include <crash_log.h>
#include <datasheet/offline.h>

#include <wx/checkbox.h>
#include <wx/sizer.h>
#include <wx/stattext.h>

PANEL_PACKAGES_AND_UPDATES::PANEL_PACKAGES_AND_UPDATES( wxWindow* parent ) :
        PANEL_PACKAGES_AND_UPDATES_BASE( parent )
{
    wxSize minSize = m_libPrefix->GetMinSize();
    int    minWidth = m_libPrefix->GetTextExtent( wxT( "XXX.XXX" ) ).GetWidth();

    m_libPrefix->SetMinSize( wxSize( minWidth, minSize.GetHeight() ) );

    // The engine: a newer build of the checks, fills and exports than the one installed, fetched at start-up
    // (common/engine_host).
    wxSizer* sizer = m_cbKicadUpdate->GetContainingSizer();
    size_t   at = 0;

    for( ; at < sizer->GetItemCount(); ++at )
    {
        if( sizer->GetItem( at )->GetWindow() == m_cbKicadUpdate )
            break;
    }

    m_cbKicadUpdate->SetLabel( _( "Check for Junction updates automatically" ) );
    m_cbKicadUpdate->SetToolTip( _( "When Junction starts, and once a day while it is open. Help > Check for "
                                    "Updates... works either way." ) );

    m_cbInstallUpdates = new wxCheckBox( m_cbKicadUpdate->GetParent(), wxID_ANY,
                                         _( "Download updates in the background and install them when Junction "
                                            "quits" ) );
    sizer->Insert( at + 1, m_cbInstallUpdates, 0, wxBOTTOM | wxLEFT, 5 );
    at++;

    m_cbKicadUpdate->Bind( wxEVT_CHECKBOX,
                           [this]( wxCommandEvent& aEvent )
                           {
                               m_cbInstallUpdates->Enable( m_cbKicadUpdate->GetValue() );
                               aEvent.Skip();
                           } );

    m_cbNewerEngines = new wxCheckBox( m_cbKicadUpdate->GetParent(), wxID_ANY,
                                       _( "Use newer engines from junctioneda.com (checks and zone fills get fixes "
                                          "without a reinstall)" ) );
    m_engineInUse = new wxStaticText( m_cbKicadUpdate->GetParent(), wxID_ANY, wxEmptyString );
    m_engineInUse->SetFont( KIUI::GetInfoFont( this ) );

    sizer->Insert( at + 1, m_cbNewerEngines, 0, wxTOP | wxBOTTOM | wxLEFT, 5 );
    sizer->Insert( at + 2, m_engineInUse, 0, wxBOTTOM | wxLEFT, 5 );

    m_cbSendCrashReports = new wxCheckBox( m_cbKicadUpdate->GetParent(), wxID_ANY,
                                           _( "Send crash reports to junctioneda.com (the error, the last actions, "
                                              "the version and system; never your designs)" ) );
    sizer->Insert( at + 3, m_cbSendCrashReports, 0, wxTOP | wxBOTTOM | wxLEFT, 5 );

    m_cbDownloadDatasheets = new wxCheckBox( m_cbKicadUpdate->GetParent(), wxID_ANY,
            _( "Download part PDFs to the project's datasheets folder for offline use" ) );
    m_cbDownloadDatasheets->SetToolTip( _( "When you open or save a local design, Junction fetches missing "
                                           "PDFs from the parts' datasheet links. Turning this off keeps "
                                           "existing copies." ) );
    sizer->Insert( at + 4, m_cbDownloadDatasheets, 0, wxTOP | wxBOTTOM | wxLEFT, 5 );

    if( ENGINE_BUNDLES::HostExecutable().IsEmpty() )
    {
        m_cbNewerEngines->Hide();
        m_engineInUse->Hide();
    }

#ifndef KICAD_UPDATE_CHECK
    m_cbKicadUpdate->Hide();
    m_cbInstallUpdates->Hide();

    // the crash reports checkbox keeps the General section
#endif
}


bool PANEL_PACKAGES_AND_UPDATES::TransferDataToWindow()
{
    if( KICAD_SETTINGS* cfg = GetAppSettings<KICAD_SETTINGS>( "kicad" ) )
    {
        m_cbKicadUpdate->SetValue( cfg->m_KiCadUpdateCheck );
        m_cbInstallUpdates->SetValue( cfg->m_KiCadInstallUpdates );
        m_cbInstallUpdates->Enable( cfg->m_KiCadUpdateCheck );
        m_cbPcmUpdate->SetValue( cfg->m_PcmUpdateCheck );
        m_libAutoAdd->SetValue( cfg->m_PcmLibAutoAdd );
        m_libAutoRemove->SetValue( cfg->m_PcmLibAutoRemove );
        m_libPrefix->SetValue( cfg->m_PcmLibPrefix );
    }

    m_cbNewerEngines->SetValue( ENGINE_BUNDLES::UseNewerEngines() );
    m_cbSendCrashReports->SetValue( CRASH_LOG::SendReports() );
    m_cbDownloadDatasheets->SetValue( DATASHEET::DownloadsEnabled() );

    wxString inUse = wxString::Format( _( "In use: %s" ), ENGINE_BUNDLES::Describe() );
    wxString failure = ENGINE_BUNDLES::LastFailure();

    if( !failure.IsEmpty() )
        inUse += wxS( "\n" ) + wxString::Format( _( "A newer engine was set aside: %s" ), failure );

    m_engineInUse->SetLabel( inUse );
    Layout();

    return true;
}


bool PANEL_PACKAGES_AND_UPDATES::TransferDataFromWindow()
{
    if( KICAD_SETTINGS* cfg = GetAppSettings<KICAD_SETTINGS>( "kicad" ) )
    {
        cfg->m_KiCadUpdateCheck = m_cbKicadUpdate->GetValue();
        cfg->m_KiCadInstallUpdates = m_cbInstallUpdates->GetValue();
        cfg->m_PcmUpdateCheck = m_cbPcmUpdate->GetValue();
        cfg->m_PcmLibAutoAdd = m_libAutoAdd->GetValue();
        cfg->m_PcmLibAutoRemove = m_libAutoRemove->GetValue();
        cfg->m_PcmLibPrefix = m_libPrefix->GetValue();
    }

    if( m_cbSendCrashReports->GetValue() != CRASH_LOG::SendReports() )
        CRASH_LOG::SetSendReports( m_cbSendCrashReports->GetValue() );

    if( m_cbDownloadDatasheets->GetValue() != DATASHEET::DownloadsEnabled() )
        DATASHEET::SetDownloadsEnabled( m_cbDownloadDatasheets->GetValue() );

    if( m_cbNewerEngines->GetValue() != ENGINE_BUNDLES::UseNewerEngines() )
    {
        ENGINE_BUNDLES::SetUseNewerEngines( m_cbNewerEngines->GetValue() );

        if( m_cbNewerEngines->GetValue() )
            ENGINE_UPDATER::CheckInBackground();
    }

    return true;
}
