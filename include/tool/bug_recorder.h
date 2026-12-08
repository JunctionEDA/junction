/*
 * This program source code file is part of Junction, based on KiCad.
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

#pragma once

#include <vector>
#include <wx/event.h>
#include <wx/timer.h>
#include <wx/string.h>

#include <tool/tool_action.h>

class wxWindow;

/// Help > Record Screen for Bug Report (COMMON_CONTROL::RecordBugReport).
class BUG_RECORDER_ACTIONS
{
public:
    static TOOL_ACTION recordBugReport;
};

/**
 * Help > Record Screen for Bug Report: grabs the editor window a few times a second while the person shows the
 * problem, then writes the frames as an animated GIF to attach to the bug report.  Frames are kept as PNG in memory
 * (a screen of the editor packs small), and recording stops by itself after MAX_SECONDS.
 */
class BUG_RECORDER : public wxEvtHandler
{
public:
    static BUG_RECORDER& Get();

    static constexpr int FRAMES_PER_SECOND = 4;
    static constexpr int MAX_SECONDS = 120;
    static constexpr int MAX_WIDTH = 1024;

    bool IsRecording() const { return m_timer.IsRunning(); }
    void Start( wxWindow* aWindow );
    void Stop();

    int    FrameCount() const { return (int) m_frames.size(); }
    double Seconds() const { return (double) m_frames.size() / FRAMES_PER_SECOND; }

    /// Writes the recording as an animated GIF; false (and aError) when it cannot.
    bool SaveGif( const wxString& aPath, wxString& aError ) const;
    void Clear() { m_frames.clear(); }

private:
    BUG_RECORDER();
    void onTimer( wxTimerEvent& aEvent );
    bool grab();

    wxTimer                                 m_timer;
    wxWindow*                               m_window = nullptr;
    std::vector<std::vector<unsigned char>> m_frames;
};
