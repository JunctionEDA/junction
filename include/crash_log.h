/*
 * This program source code file is part of Junction, a KiCad fork.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 */

/**
 * @file crash_log.h
 *
 * Crash reports for the desktop app.  Every crash, and every error that escapes an event handler, writes a short
 * plain-text report (what went wrong, the stack, the last actions, the version and OS; never design content) to
 * <user cache>/crash-reports/.  An error inside an event handler no longer ends the program: it is recorded, the
 * person is told, and the editor keeps running so the work can be saved.  On the next start the reports are sent to
 * junctioneda.com (/api/desktop/crash-reports) unless the person turned that off in Preferences > Packages and
 * Updates, where the maintainers read them (admin page, MCP crash_reports).
 */

#pragma once

#include <exception>
#include <kicommon.h>
#include <wx/string.h>

namespace CRASH_LOG
{

/// Install the handlers: fatal signals (POSIX), unhandled SEH exceptions (Windows) and std::terminate.  Call once,
/// early in start-up; later calls do nothing.
KICOMMON_API void Install( const wxString& aProgram );

/**
 * Record an exception that escaped an event handler (the program keeps running).  Repeats of the same error are
 * counted rather than written again.
 *
 * @return the report's path, or empty when it was a repeat or could not be written.
 */
KICOMMON_API wxString RecordException( std::exception_ptr aPtr, const wxString& aWhere );

/// The text of an exception: its type and what() for a std::exception, the message for an IO_ERROR.
KICOMMON_API wxString Describe( std::exception_ptr aPtr );

/**
 * The release-build answer to an exception in the main loop (wxApp::OnExceptionInMainLoop): record it, tell the
 * person once in a while that the editor hit an error and kept going, and keep running.
 *
 * @return true to keep the event loop running.
 */
KICOMMON_API bool HandleMainLoopException();

/// Note an action (tool run, dialog opened, ...) for the "recent actions" of a later report.  Cheap; thread-safe.
KICOMMON_API void Breadcrumb( const wxString& aCategory, const wxString& aMessage );

/// True while the unattended smoke test runs (JX_SMOKE_TEST): message boxes are logged instead of shown, so
/// nothing waits for a click.
KICOMMON_API bool Unattended();

/// Where the reports are kept.
KICOMMON_API wxString ReportDir();

/// Whether reports are sent to junctioneda.com (default yes).
KICOMMON_API bool SendReports();
KICOMMON_API void SetSendReports( bool aSend );

/// Send the reports left by earlier runs, on a background thread, then delete the sent ones.  Once per process.
KICOMMON_API void SendPendingInBackground();

/// Send the waiting reports now (blocking).  Returns how many were sent.
KICOMMON_API int SendPendingNow();

} // namespace CRASH_LOG
