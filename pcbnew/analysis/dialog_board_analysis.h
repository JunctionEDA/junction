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
#include <map>
#include <memory>
#include <vector>

#include <dialog_shim.h>
#include <nlohmann/json.hpp>
#include <wx/timer.h>

#include "analysis_overlay.h"
#include "pdn_ac.h"
#include "si_check.h"
#include "thermal_map.h"

class PCB_EDIT_FRAME;
class HTML_WINDOW;
class wxBoxSizer;
class wxCheckBox;
class wxChoice;
class wxComboBox;
class wxListCtrl;
class wxListEvent;
class wxPanel;
class wxStaticBoxSizer;
class wxTextCtrl;
class wxButton;
class wxNotebook;

/// The map picture in a dialog: a layer's cells over the outline, with a colour scale.
class ANALYSIS_MAP_PANEL;
/// A waveform (volts against ns) or an eye (density with its mask), drawn for the Signal Integrity pages.
class SI_PLOT_PANEL;
namespace ANALYSIS { class HEAT_INPUTS_PANEL; class DATASHEET_FACTS_JOB; }
class wxStaticText;


class DIALOG_BOARD_ANALYSIS : public DIALOG_SHIM
{
public:
    /// With aFirstPage the columns sit on the first page of a notebook, and addPage() adds more pages laid out alike.
    DIALOG_BOARD_ANALYSIS( PCB_EDIT_FRAME* aFrame, const wxString& aTitle, bool aWithMap = true,
                           const wxString& aFirstPage = wxEmptyString );
    ~DIALOG_BOARD_ANALYSIS() override;

protected:
    /// Read the settings, snapshot the board and start the solve; the job runs off the main thread.
    virtual std::function<void()> prepareRun( wxString& aError ) = 0;
    /// The job finished (on the main thread): show what it found.
    virtual void showResult() = 0;
    /// The layer, map and marks to draw (canvas and picture) for the current settings.
    virtual void restyle() = 0;

    /// A notebook page with its own settings column, result column and verdict.
    struct PAGE
    {
        wxPanel*     left = nullptr;
        wxPanel*     right = nullptr;
        wxBoxSizer*  leftSizer = nullptr;
        wxBoxSizer*  rightSizer = nullptr;
        HTML_WINDOW* summary = nullptr;
    };

    PAGE addPage( const wxString& aTitle );
    /// The page shown (0 with no notebook).
    int  page() const;
    /// The page changed: the verdict box is the new page's; the markers follow in restyle().
    virtual void pageChanged() {}

    void run();
    void setSummary( const wxString& aHtml );
    void setOverlay( const ANALYSIS::LAYER_MAP* aMap, double aLo, double aHi, const wxString& aUnit,
                     std::vector<ANALYSIS_OVERLAY::STROKE> aStrokes, std::vector<ANALYSIS_OVERLAY::MARK> aMarks );
    /// Markers on the board without a map (signal integrity), shown while "show on board" is ticked.
    void setPins( std::vector<ANALYSIS_OVERLAY::PIN> aPins, std::vector<ANALYSIS_OVERLAY::SEG> aSegs = {} );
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
    wxNotebook*          m_book = nullptr;
    std::vector<PAGE>    m_pages;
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
    ~DIALOG_POWER_INTEGRITY();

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

    // AC Impedance (pdn_ac)
    void buildAc( const PAGE& aPage );
    void showAc();

    wxChoice*      m_acNet;
    wxTextCtrl*    m_acLoad;
    wxTextCtrl*    m_acTarget;
    wxTextCtrl*    m_acRipple;
    wxTextCtrl*    m_acStep;
    wxTextCtrl*    m_acFmax;
    wxTextCtrl*    m_acVrmR;
    wxTextCtrl*    m_acVrmL;
    wxCheckBox*    m_acSuggest;
    SI_PLOT_PANEL* m_acPlot;
    wxListCtrl*    m_capList;
    HTML_WINDOW*   m_acSuggestions;
    int                                   m_runPage = 0;
    ANALYSIS::PDN_OPTIONS                 m_acOptions;
    std::unique_ptr<ANALYSIS::PDN_RESULT> m_acRes;
    std::vector<ANALYSIS::PDN_CAP>        m_capsShown;

    // the source, loads and currents worked out from the design (design_inputs.cpp) for the chosen net
    void fillDc();
    void fillAc();
    /// Sets a field to a worked-out value unless the person typed in it for this net.
    void put( wxTextCtrl* aField, const wxString& aValue, const std::string& aNet );
    const nlohmann::json* railOf( const wxString& aNet ) const;

    nlohmann::json                                  m_inputs;
    std::vector<std::string>                        m_sheetsRead, m_sheetsFailed;
    size_t                                          m_sheetsTotal = 0;
    std::shared_ptr<ANALYSIS::DATASHEET_FACTS_JOB>  m_job;
    std::map<wxTextCtrl*, std::pair<wxString, std::string>> m_filled;   ///< field -> (value put, net)
    wxStaticText*                                   m_dcFrom = nullptr;
    wxStaticText*                                   m_acFrom = nullptr;
};


class DIALOG_THERMAL_MAP : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_THERMAL_MAP( PCB_EDIT_FRAME* aFrame );
    ~DIALOG_THERMAL_MAP();

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    std::unique_ptr<ANALYSIS::HEAT_INPUTS_PANEL> m_heat;   ///< the parts' power and rails' current from the design
    wxCheckBox* m_couple;
    wxTextCtrl* m_ambient;
    wxTextCtrl* m_airflow;
    wxTextCtrl* m_boardMax;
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
    void pageChanged() override;

private:
    enum { CHECKS = 0, WAVEFORM, CHANNEL, DDR };

    void buildWaveform( const PAGE& aPage );
    void buildChannel( const PAGE& aPage );
    void buildDdr( const PAGE& aPage );
    void fillNets();
    /// A net typed or picked in a page: the board's name for it, or empty.
    std::string netOf( wxComboBox* aBox ) const;
    wxComboBox* netRow( wxSizer* aBox );
    /// The project's IBIS, AMI and Touchstone files, name to text, for the request's "files".
    nlohmann::json modelFiles() const;
    void showWaveform( const nlohmann::json& r );
    /// The net's sections (layer, length, width, impedance, step), a click shows one on the board.
    wxListCtrl* sectionsList( const PAGE& p, int aPage );
    void        showSections( wxListCtrl* aList, const nlohmann::json& r );

    void showChannel( const nlohmann::json& r );
    void showDdr( const nlohmann::json& r );
    void showFindings( wxListCtrl* aList, const nlohmann::json& r );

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

    // Waveform
    wxComboBox*    m_wNet;
    wxTextCtrl*    m_wDriver;
    wxTextCtrl*    m_wModels;
    wxChoice*      m_wCorner;
    wxTextCtrl*    m_wFreq;
    wxCheckBox*    m_wXtalk;
    SI_PLOT_PANEL* m_wPlot;
    SI_PLOT_PANEL* m_wXPlot;
    wxListCtrl*    m_wRx;
    wxListCtrl*    m_wXList;
    wxListCtrl*    m_wSect;
    wxListCtrl*    m_wFind;

    // Eye / Channel
    wxComboBox*    m_cNet;
    wxChoice*      m_cTouchstone;
    wxTextCtrl*    m_cRate;
    wxTextCtrl*    m_cFfe;
    wxTextCtrl*    m_cCtle;
    wxTextCtrl*    m_cDfe;
    wxChoice*      m_cTxAmi;
    wxChoice*      m_cRxAmi;
    wxTextCtrl*    m_cModels;
    wxTextCtrl*    m_cRj;
    SI_PLOT_PANEL* m_cEye;
    wxListCtrl*    m_cSect;
    wxListCtrl*    m_cFind;

    // DDR Timing
    wxChoice*      m_dFamily;
    wxTextCtrl*    m_dRate;
    wxTextCtrl*    m_dController;
    wxTextCtrl*    m_dMemories;
    wxTextCtrl*    m_dModels;
    wxCheckBox*    m_dSimulate;
    wxListCtrl*    m_dChecks;
    wxListCtrl*    m_dNets;
    wxListCtrl*    m_dFind;

    std::vector<std::string> m_netNames;     ///< the net choices' names, routed nets first
    std::vector<std::string> m_amiFiles, m_tsFiles;
    int                      m_runPage = 0;
    nlohmann::json           m_request;
    nlohmann::json           m_answer[4];    ///< each page's last answer
    std::vector<std::pair<ANALYSIS::PT, std::string>> m_marks[4]; ///< each page's findings on the board
};

#endif
