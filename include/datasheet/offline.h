/*
 * This program source code file is part of Junction, a KiCad fork.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#pragma once

#include <kicommon.h>
#include <wx/string.h>
#include <vector>


namespace DATASHEET
{

KICOMMON_API bool DownloadsEnabled();
KICOMMON_API void SetDownloadsEnabled( bool aEnabled );

/// Queue raw, unexpanded field values. No editor, project or document objects leave the UI thread.
KICOMMON_API void DownloadMissing( const wxString& aProjectDir, const std::vector<wxString>& aUrls );

/// Discard queued work and interrupt the active request without blocking the UI.
KICOMMON_API void CancelDownloads();

/// Existing local copy for a datasheet link, or an empty string to use the original URL.
KICOMMON_API wxString LocalCopy( const wxString& aProjectDir, const wxString& aUrl );

} // namespace DATASHEET
