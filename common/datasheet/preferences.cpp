// This file is part of Junction, a KiCad fork. SPDX-License-Identifier: GPL-3.0-or-later

#include <datasheet/offline.h>
#include <paths.h>
#include <wx/file.h>
#include <wx/filename.h>
#include <wx/utils.h>


// A dedicated opt-out file lets standalone editors and other manager windows see
// the change without rereading or overwriting each other's settings.
static const wxString& disabledFile()
{
    static const wxString file = wxFileName( PATHS::GetUserSettingsPath(),
                                             wxS( "junction-no-datasheet-downloads" ) ).GetFullPath();
    return file;
}


bool DATASHEET::DownloadsEnabled()
{
    static const bool unattended = wxGetEnv( wxS( "JX_SMOKE_TEST" ), nullptr )
                                   || wxGetEnv( wxS( "JX_UPDATE_TEST" ), nullptr );
    return !unattended && !wxFileName::Exists( disabledFile() );
}


void DATASHEET::SetDownloadsEnabled( bool aEnabled )
{
    if( aEnabled )
    {
        if( wxFileExists( disabledFile() ) )
            wxRemoveFile( disabledFile() );
    }
    else
    {
        CancelDownloads();

        if( !wxFileName::Exists( disabledFile() ) )
        {
            wxFileName::Mkdir( PATHS::GetUserSettingsPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );
            wxFile marker;
            marker.Create( disabledFile(), false );
        }
    }
}
