/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2023 Mark Roszko <mark.roszko@gmail.com>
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

#include <dialogs/dialog_update_notice.h>

#include <bitmaps.h>

#include "desktop_update.h"

DIALOG_UPDATE_NOTICE::DIALOG_UPDATE_NOTICE( wxWindow* aWindow, const wxString& aNewVersion, const wxString& aMore,
                                            bool aCanInstall, std::function<void()> aShowDetails ) :
        DIALOG_UPDATE_NOTICE_BASE( aWindow ),
        m_showDetails( std::move( aShowDetails ) )
{
    m_icon->SetBitmap( KiBitmapBundleDef( BITMAPS::icon_kicad, 48 ) );
    m_messageLine1->SetLabelText( wxString::Format( _( "Junction %s is out" ), aNewVersion ) );

    wxString text = wxString::Format( _( "You have %s." ), DESKTOP_UPDATE::CurrentVersion() );

    if( !aMore.IsEmpty() )
        text += wxS( "\n" ) + aMore;

    m_messageLine2->SetLabelText( text );
    m_messageLine2->Wrap( FromDIP( 480 ) );

    m_skipBtn->SetToolTip( _( "Say nothing about this version again. Later versions are still announced." ) );
    m_btnRemind->SetLabel( _( "&Later" ) );
    m_btnRemind->SetToolTip( _( "Close this message and change nothing." ) );
    m_btnDetailsPage->SetLabel( _( "&What's New" ) );
    m_btnDetailsPage->SetToolTip( _( "Open this release's page in your browser." ) );

    if( aCanInstall )
    {
        m_btnDownloadPage->SetLabel( _( "&Install" ) );
        m_btnDownloadPage->SetToolTip( _( "Download it in the background and install it when you quit Junction." ) );
    }

    m_btnDownloadPage->SetDefault();
    SetEscapeId( m_btnRemind->GetId() );        // none of the buttons has an id that Escape would find by itself

    Layout();
    Fit();
    Centre();
}


void DIALOG_UPDATE_NOTICE::OnSkipThisVersionClicked( wxCommandEvent& aEvent )
{
    EndModal( wxID_NO );
}


void DIALOG_UPDATE_NOTICE::OnBtnRemindMeClicked( wxCommandEvent& aEvent )
{
    EndModal( wxID_CANCEL );
}


void DIALOG_UPDATE_NOTICE::OnBtnDetailsPageClicked( wxCommandEvent& aEvent )
{
    m_showDetails();
}


void DIALOG_UPDATE_NOTICE::OnBtnDownloadsPageClicked( wxCommandEvent& aEvent )
{
    EndModal( wxID_YES );
}
