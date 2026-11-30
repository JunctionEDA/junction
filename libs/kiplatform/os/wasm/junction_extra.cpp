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

// KIPLATFORM functions newer than the wasm layer beside this file (which comes from pcbjam): the in-memory file
// system of a wasm module has nothing to flush, map or mark, and the engine opens no windows.

#include <kiplatform/environment.h>
#include <kiplatform/io.h>
#include <kiplatform/touchpad.h>
#include <kiplatform/ui.h>

#include <cstdio>
#include <wx/event.h>
#include <wx/gdicmn.h>
#include <wx/window.h>


bool KIPLATFORM::IO::FlushToDisk( FILE* aFp )
{
    return aFp && std::fflush( aFp ) == 0;
}


KIPLATFORM::IO::MAPPED_FILE::MAPPED_FILE( const wxString& aFileName )
{
    readIntoBuffer( aFileName );
}


KIPLATFORM::IO::MAPPED_FILE::~MAPPED_FILE()
{
}


KIPLATFORM::IO::TARGET_ATTRS KIPLATFORM::IO::CaptureTargetAttributes( const wxString& aPath )
{
    return TARGET_ATTRS();
}


bool KIPLATFORM::IO::ApplyTargetAttributes( const wxString& aPath, const TARGET_ATTRS& aAttrs )
{
    return true;
}


bool KIPLATFORM::ENV::IsRemovablePath( const wxString& aPath )
{
    return false;
}


bool KIPLATFORM::UI::IsNativeTouchpadGestureAvailable()
{
    return false;
}


wxKeyEvent KIPLATFORM::UI::GetNativePopupDismissalEvent()
{
    return wxKeyEvent();
}


bool KIPLATFORM::UI::PrepareChoicePopup( wxWindow* aControl )
{
    return false;
}


void KIPLATFORM::UI::StabilizeWindowPosition( wxWindow* aWindow )
{
}


wxPoint KIPLATFORM::UI::GetRestorablePosition( wxWindow* aWindow )
{
    return aWindow ? aWindow->GetPosition() : wxDefaultPosition;
}
