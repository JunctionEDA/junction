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
 * @file dialog_board_analysis.h
 * Inspect > Power Integrity... and Inspect > Thermal Map...: the desktop's dialogs for the board analyses, laid out
 * as the web editor's (settings on the left; the verdict, the map and the tables on the right), modeless, with the
 * map drawn over the board in the canvas.  The solve runs on a worker thread on a snapshot of the board, so the
 * editor stays live while it runs.
 */

#ifndef DIALOG_BOARD_ANALYSIS_H
#define DIALOG_BOARD_ANALYSIS_H

#include <atomic>
#include <functional>
#include <future>
#include <memory>

#include <dialog_shim.h>
#include <wx/timer.h>

#include "analysis_overlay.h"
#include "si_check.h"
#include "thermal_map.h"

class PCB_EDIT_FRAME;
class HTML_WINDOW;
class wxBoxSizer;
class wxCheckBox;
class wxChoice;
class wxListCtrl;
class wxListEvent;
class wxPanel;
class wxStaticBoxSizer;
class wxTextCtrl;
class wxButton;
class wxNotebook;

/// The map picture in a dialog: a layer's cells over the outline, with a colour scale.
class ANALYSIS_MAP_PANEL;


class DIALOG_BOARD_ANALYSIS : public DIALOG_SHIM
{
public:
    DIALOG_BOARD_ANALYSIS( PCB_EDIT_FRAME* aFrame, const wxString& aTitle, bool aWithMap = true );
    ~DIALOG_BOARD_ANALYSIS() override;

protected:
    /// Read the settings, snapshot the board and start the solve; the job runs off the main thread.
    virtual std::function<void()> prepareRun( wxString& aError ) = 0;
    /// The job finished (on the main thread): show what it found.
    virtual void showResult() = 0;
    /// The layer, map and marks to draw (canvas and picture) for the current settings.
    virtual void restyle() = 0;

    void run();
    void setSummary( const wxString& aHtml );
    void setOverlay( const ANALYSIS::LAYER_MAP* aMap, double aLo, double aHi, const wxString& aUnit,
                     std::vector<ANALYSIS_OVERLAY::STROKE> aStrokes, std::vector<ANALYSIS_OVERLAY::MARK> aMarks );
    /// Markers on the board without a map (signal integrity), shown while "show on board" is ticked.
    void setPins( std::vector<ANALYSIS_OVERLAY::PIN> aPins );
    void focusOn( double x, double y );
    void refreshCanvas();

    wxStaticBoxSizer* box( wxWindow* aParent, wxSizer* aInto, const wxString& aTitle );
    wxTextCtrl* textRow( wxWindow* aParent, wxSizer* aBox, const wxString& aLabel, const wxString& aValue,
                         const wxString& aHint = wxEmptyString );
    wxChoice* choiceRow( wxWindow* aParent, wxSizer* aBox, const wxString& aLabel );
    wxListCtrl* list( wxWindow* aParent, wxSizer* aInto, const wxString& aTitle, const std::vector<wxString>& aCols,
                      int aHeight );
    void note( wxWindow* aParent, wxSizer* aInto, const wxString& aText );

    /// Findings as HTML lines, coloured by level.
    static wxString findingsHtml( const std::vector<ANALYSIS::FINDING>& aFindings,
                                  const std::vector<std::string>& aNotes );
    static wxString esc( const std::string& aText );
    static double   numOf( wxTextCtrl* aCtrl, double aDefault );

    PCB_EDIT_FRAME*      m_frame;
    wxPanel*             m_left;
    wxPanel*             m_right;
    wxBoxSizer*          m_leftSizer;
    wxBoxSizer*          m_rightSizer;
    HTML_WINDOW*         m_summary;
    ANALYSIS_MAP_PANEL*  m_picture;
    wxCheckBox*          m_showOnBoard;
    wxButton*            m_runButton;
    ANALYSIS_OVERLAY     m_overlay;
    bool                 m_overlayInView = false;
    ANALYSIS::RINGS      m_outline;      ///< the board outline the map picture is framed by

    std::future<void>    m_job;
    std::atomic<bool>    m_running{ false };
    wxString             m_jobError;
    wxTimer              m_poll;

private:
    void onPoll( wxTimerEvent& aEvent );
    void onClose( wxCloseEvent& aEvent );
};


class DIALOG_POWER_INTEGRITY : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_POWER_INTEGRITY( PCB_EDIT_FRAME* aFrame );

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    wxChoice*   m_net;
    wxTextCtrl* m_source;
    wxTextCtrl* m_current;
    wxTextCtrl* m_loads;
    wxTextCtrl* m_maxPct;
    wxTextCtrl* m_rise;
    wxTextCtrl* m_cell;
    wxChoice*   m_what;
    wxChoice*   m_layer;
    wxListCtrl* m_loadList;
    wxListCtrl* m_copperList;

    std::unique_ptr<ANALYSIS::PHYSICS>   m_phys;
    ANALYSIS::IR_OPTIONS                 m_options;
    std::unique_ptr<ANALYSIS::IR_RESULT> m_res;
    std::vector<ANALYSIS::PT>            m_loadAt, m_copperAt;
};


class DIALOG_THERMAL_MAP : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_THERMAL_MAP( PCB_EDIT_FRAME* aFrame );

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    wxTextCtrl* m_powers;
    wxTextCtrl* m_rails;
    wxCheckBox* m_couple;
    wxTextCtrl* m_ambient;
    wxTextCtrl* m_airflow;
    wxTextCtrl* m_boardMax;
    wxTextCtrl* m_limits;
    wxTextCtrl* m_cell;
    wxChoice*   m_layer;
    wxListCtrl* m_partList;
    wxListCtrl* m_spotList;
    wxListCtrl* m_railList;

    std::unique_ptr<ANALYSIS::PHYSICS>        m_phys;
    ANALYSIS::THERMAL_OPTIONS                 m_options;
    std::unique_ptr<ANALYSIS::THERMAL_RESULT> m_res;
};



/// Inspect > Signal Integrity...: the return path under the fast nets, return vias, via stubs and backdrills.
class DIALOG_SIGNAL_INTEGRITY : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_SIGNAL_INTEGRITY( PCB_EDIT_FRAME* aFrame );

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    /// Via Properties > Backdrill on every via of the plan, as one undoable commit.
    void applyBackdrills();

    wxChoice*   m_scope;
    wxTextCtrl* m_nets;
    wxTextCtrl* m_rate;
    wxTextCtrl* m_stub;
    wxTextCtrl* m_margin;
    wxTextCtrl* m_reach;
    wxListCtrl* m_netList;
    wxListCtrl* m_findList;
    wxListCtrl* m_drillList;
    HTML_WINDOW* m_drillNotes;
    wxButton*   m_backdrillButton;

    std::unique_ptr<ANALYSIS::PHYSICS>   m_phys;
    ANALYSIS::SI_OPTIONS                 m_options;
    std::unique_ptr<ANALYSIS::SI_RESULT> m_res;
    std::vector<int>                     m_shown;      ///< findings in the list's order (errors first)
    int                                  m_selected = -1;
};

#endif
