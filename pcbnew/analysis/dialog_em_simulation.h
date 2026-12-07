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

/**
 * @file dialog_em_simulation.h
 * Inspect > EM Simulation (openEMS)...: the board's antenna or RF feed, laid out as the web editor's dialog
 * (editor/pcbdialogs/em-sim.ts).  What is simulated is read off the board by the C++ core (em_model.h) and drawn over
 * it.  A feed (a chip antenna's, or a line between two ports) is solved here as transmission lines (em_line.h) on a
 * worker thread; a printed antenna, or a feed with Solver "3D", goes to openEMS: the Junction server's queue for an
 * online board, else openEMS on this computer (server/em/junction_em.py, installed with the program, run by a Python
 * that can import openEMS).
 */

#ifndef DIALOG_EM_SIMULATION_H
#define DIALOG_EM_SIMULATION_H

#include <future>
#include <optional>

#include "dialog_board_analysis.h"
#include "em_model.h"

class wxGauge;
class wxProcess;
class wxProcessEvent;
class wxStaticText;
class EM_PLOT_PANEL;

class DIALOG_EM_SIMULATION : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_EM_SIMULATION( PCB_EDIT_FRAME* aFrame );
    ~DIALOG_EM_SIMULATION() override;

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    /// Read the board out for the current settings: what is simulated, drawn over the board.
    void preview();
    ANALYSIS::EM_OPTIONS options() const;
    void remember();

    /// The 3D solve: on the server for an online board, else openEMS on this computer.
    void start3d();
    void stop3d();
    void onTick( wxTimerEvent& aEvent );
    void onProcessEnd( wxProcessEvent& aEvent );
    void follow( const std::string& aLine );
    void readLocalOutput();
    void finish3d( const nlohmann::json& aResult, const wxString& aError );
    void setBusy( bool aBusy );

    void showAnswer( const nlohmann::json& aResult, const nlohmann::json& aSections, const std::string& aStatus,
                     const std::vector<std::string>& aMoreNotes );
    void saveTouchstone();

    wxChoice*      m_antenna;
    wxComboBox*    m_net;
    wxTextCtrl*    m_source;
    wxTextCtrl*    m_load;
    wxTextCtrl*    m_b0;
    wxTextCtrl*    m_b1;
    wxChoice*      m_solver;
    wxChoice*      m_quality;
    wxCheckBox*    m_farfield;
    wxCheckBox*    m_whole;
    HTML_WINDOW*   m_found;
    wxStaticText*  m_status;
    wxGauge*       m_gauge;
    EM_PLOT_PANEL* m_plot;
    wxListCtrl*    m_sections;
    wxButton*      m_stopButton;
    wxButton*      m_saveButton;

    std::vector<std::string> m_antennas;
    std::vector<std::string> m_nets;

    std::unique_ptr<ANALYSIS::PHYSICS> m_phys;
    std::optional<ANALYSIS::EM_PLAN>   m_plan;
    wxString                           m_planError;
    nlohmann::json                     m_lineAnswer;   ///< the worker's answer
    nlohmann::json                     m_lastResult;   ///< the EmResult shown (for Save Touchstone)
    std::string                        m_lastTitle;
    bool                               m_lineRun = false;

    // a 3D run
    enum WHERE { NOWHERE, SERVER, LOCAL };
    WHERE                    m_where = NOWHERE;
    wxTimer                  m_tick;
    wxString                 m_server, m_token, m_job;
    std::future<nlohmann::json> m_request;      ///< a call to the server in flight
    std::string              m_requestKind;
    wxProcess*               m_proc = nullptr;
    long                     m_pid = 0;
    wxString                 m_workDir;
    std::string              m_outBuf, m_errBuf;
    std::vector<std::string> m_log;
    double                   m_progress = 0, m_endDb = 40;
    bool                     m_peakSeen = false;
    std::string              m_phase, m_runError;
    nlohmann::json           m_mesh;
    long long                m_started = 0;
    bool                     m_localEnded = false;
    int                      m_localStatus = 0;
};

#endif
