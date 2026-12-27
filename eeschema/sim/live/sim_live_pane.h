/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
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

#pragma once

#include <functional>
#include <map>
#include <memory>
#include <vector>

#include <kiid.h>
#include <sch_sheet_path.h>
#include <wx/panel.h>
#include <wx/timer.h>

#include "sim_live_engine.h"

class SCH_EDIT_FRAME;
class SIM_PLOT_TAB;
class wxButton;
class wxCheckBox;
class wxChoice;
class wxFlexGridSizer;
class wxImageList;
class wxListCtrl;
class wxListEvent;
class wxSlider;
class wxStaticText;
class wxTextCtrl;
class wxBoxSizer;


/**
 * The docked "Simulation" pane of the schematic editor's Simulate mode.
 *
 * Left to right: the analysis strip (analysis, its short settings, Run), the plot with a
 * time/frequency scrubber, and the probe list (colour, signal, value at the cursor, remove).
 * The canvas side (hover readouts, click-to-probe) is SIM_LIVE_TOOL.
 */
class SIM_LIVE_PANE : public wxPanel
{
public:
    enum PROBE_KIND
    {
        PROBE_VOLTAGE,
        PROBE_PIN_CURRENT,
        PROBE_SEGMENT_CURRENT,
        PROBE_POWER
    };

    struct PROBE
    {
        PROBE_KIND     kind = PROBE_VOLTAGE;
        wxString       label;      ///< What the list and the plot call it, unique
        wxString       signal;     ///< ngspice signal ("V(/out)", "I(R1)", "P(R1)")
        double         sign = 1.0; ///< Turns the signal into the probed direction
        wxString       ref;        ///< The part, for currents and power
        SCH_SHEET_PATH sheet;      ///< For segment currents
        wxString       net;        ///< The net: of a voltage, a pin, a segment (its states are listed)
        KIID           wire;       ///< For segment currents
        wxColour       colour;
    };

    explicit SIM_LIVE_PANE( SCH_EDIT_FRAME* aFrame );
    ~SIM_LIVE_PANE() override;

    static wxString PaneName() { return wxS( "SimulationLive" ); }

    /// The engine, created on first use.
    SIM_LIVE_ENGINE& Engine();
    bool             HasEngine() const { return m_engine != nullptr; }

    /// The point the scrubber is on (0 for an operating point).
    int GetCursorIndex() const { return m_cursorIndex; }

    /// "t = 1.20 ms", "f = 10.0 kHz", or empty for an operating point.
    wxString CursorLabel() const;

    /// Add a probe (ignored when one with the same label is listed).
    void AddProbe( PROBE aProbe );

    void RunAnalysis();
    void StopAnalysis();

    /// Results no longer match the schematic (it was reloaded).
    void SchematicChanged();

    void SetOnCursorChanged( std::function<void()> aHandler ) { m_onCursorChanged = std::move( aHandler ); }
    void SetOnResults( std::function<void()> aHandler ) { m_onResults = std::move( aHandler ); }

private:
    enum ANALYSIS
    {
        AN_SCHEMATIC,
        AN_OP,
        AN_DC,
        AN_AC,
        AN_TRAN,
        AN_NOISE,
        AN_COUNT
    };

    void buildAnalysisStrip( wxBoxSizer* aSizer );
    void buildPlotArea( wxBoxSizer* aSizer );
    void buildProbeList( wxBoxSizer* aSizer );

    void     onAnalysisChanged();
    void     storeFields();
    wxString buildCommand( wxString* aError );

    void onTimer( wxTimerEvent& aEvent );
    void onRunFinished();
    void addDefaultProbes();
    void rebuildPlot();
    void updateTrace( const PROBE& aProbe );
    void setCursorIndex( int aIndex, bool aFromSlider );
    void updateProbeValues();
    void refreshProbeRow( long aRow );
    void removeProbe( long aRow );
    void onProbeListClick( wxMouseEvent& aEvent );
    void refreshStates();
    void setStatus( const wxString& aText, bool aError = false );
    void bindPlotClicks();

    /// The plot's x coordinate of a value (log axes plot log10 normalised).
    double toPlotX( double aX ) const;
    int    nearestIndex( double aPlotX ) const;
    bool   isLogX() const;

    bool                probeValue( const PROBE& aProbe, double* aValue );
    std::vector<double> probeSeries( const PROBE& aProbe );

    SCH_EDIT_FRAME*                  m_frame;
    std::unique_ptr<SIM_LIVE_ENGINE> m_engine;

    // analysis strip
    wxChoice*                            m_analysis = nullptr;
    wxFlexGridSizer*                     m_fieldsSizer = nullptr;
    std::vector<wxStaticText*>           m_fieldLabels;
    std::vector<wxTextCtrl*>             m_fieldCtrls;
    std::map<int, std::vector<wxString>> m_fieldValues;
    wxCheckBox*                          m_estimate = nullptr;
    wxButton*                            m_runButton = nullptr;
    wxButton*                            m_stopButton = nullptr;
    wxStaticText*                        m_status = nullptr;
    int                                  m_lastAnalysis = -1;

    // plot
    wxPanel*      m_plotHolder = nullptr;
    wxBoxSizer*   m_plotSizer = nullptr;
    SIM_PLOT_TAB* m_plotTab = nullptr;
    wxStaticText* m_plotPlaceholder = nullptr;
    wxSlider*     m_scrubber = nullptr;
    wxStaticText* m_cursorText = nullptr;
    wxPoint       m_plotDownPos;
    bool          m_plotCursorStale = false; ///< the plot's X scale is set on its first paint: place it again then

    // probes
    wxListCtrl*        m_probeList = nullptr;
    wxImageList*       m_images = nullptr;
    int                m_trashImage = -1;
    std::vector<PROBE> m_probes;

    // the possible states of the selected probe's net
    wxStaticText*         m_statesTitle = nullptr;
    wxListCtrl*           m_stateList = nullptr;
    std::vector<wxString> m_stateDetails;
    long                  m_statesRow = -1;

    wxTimer m_timer;
    int     m_cursorIndex = 0;

    std::function<void()> m_onCursorChanged;
    std::function<void()> m_onResults;
};
