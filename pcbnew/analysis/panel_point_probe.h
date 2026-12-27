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
 * @file panel_point_probe.h
 * Inspect > Analyze Point (and the canvas's right-click Analyze Point): the docked "Point Analysis" pane at the
 * bottom of the board editor.  It asks the shared engine (analysis_json.cpp, kind "point_probe") what the copper,
 * the stackup, the DC solve and the thermal map say at a point, and shows the answer's display-ready `values` list
 * as rows grouped by section (estimates marked "~", their source in the last column), the `profile` block as a plot
 * along the net's path with a cursor at the point, and a crosshair and the path over the board.  Probes can be
 * pinned; two pinned probes selected together are compared row by row.
 *
 * The board is read on the main thread; the solve runs on a worker, so the editor stays live while it runs.
 */

#ifndef PANEL_POINT_PROBE_H
#define PANEL_POINT_PROBE_H

#include <atomic>
#include <future>
#include <memory>
#include <vector>

#include <layer_ids.h>
#include <math/vector2d.h>
#include <nlohmann/json.hpp>
#include <wx/panel.h>
#include <wx/timer.h>

#include "analysis_overlay.h"

class PCB_EDIT_FRAME;
class WX_GRID;
class wxButton;
class wxListCtrl;
class wxAuiManagerEvent;
class wxStaticText;
class POINT_PROFILE_PLOT;


class PANEL_POINT_PROBE : public wxPanel
{
public:
    PANEL_POINT_PROBE( PCB_EDIT_FRAME* aFrame );
    ~PANEL_POINT_PROBE() override;

    /// The wxAuiManager pane name.
    static wxString PaneName() { return wxS( "PointAnalysis" ); }

    /**
     * Analyze the board at aPos (board units).  aLayer is the copper layer to probe (UNDEFINED_LAYER: the engine
     * takes the topmost copper with an item under the point), aItemUuid the item the person right-clicked, if any.
     * A probe asked while one is solving replaces any waiting one and runs when the solve ends.
     */
    void Probe( const VECTOR2I& aPos, PCB_LAYER_ID aLayer = UNDEFINED_LAYER,
                const wxString& aItemUuid = wxEmptyString );

    /// Forget the current probe (the pinned ones stay) and take the marker off the board.
    void ClearProbe();

    /// The board was reloaded or replaced: every probe, pinned or not, belonged to the old one.
    void BoardChanged();

    /// Take the overlay off the canvas for good (the frame is closing; the view goes before this pane).
    void DetachFromCanvas();

private:
    struct PROBE
    {
        nlohmann::json answer;
        wxString       label;
        double         x = 0, y = 0;   ///< mm
    };

    void startJob( const nlohmann::json& aRequest );
    void onPoll( wxTimerEvent& aEvent );
    void onPaneClose( wxAuiManagerEvent& aEvent );

    void showProbe();
    void showCompare( const PROBE& aA, const PROBE& aB );
    void fillHeader( const nlohmann::json& aAnswer, bool aSolving );
    void fillGrid( const nlohmann::json& aAnswer );
    void addGroupRow( const wxString& aTitle );
    void addValueRow( const wxString& aName, const wxString& aValue, const wxString& aUnit, const wxString& aSource,
                      const wxString& aTip, bool aEstimated );
    void updatePinList();
    void pinCurrent();
    void onPinSelection();
    void refreshOverlay();
    void reprobeAlongPath( double aS );
    void probeAt( double aXmm, double aYmm, const std::string& aLayer, const std::string& aItem );

    static wxString valueText( const nlohmann::json& aValue );
    static wxString groupTitle( const std::string& aGroup );
    static wxString probeLabel( const nlohmann::json& aAnswer );

    PCB_EDIT_FRAME*     m_frame;
    wxStaticText*       m_title;
    wxStaticText*       m_status;
    wxButton*           m_pinButton;
    wxButton*           m_clearButton;
    WX_GRID*            m_grid;
    POINT_PROFILE_PLOT* m_plot;
    wxListCtrl*         m_pins;
    wxButton*           m_unpinButton;

    std::vector<wxString> m_rowTips;   ///< the source tooltip of each grid row

    bool                m_hasProbe = false;
    PROBE               m_probe;
    std::vector<PROBE>  m_pinned;

    ANALYSIS_OVERLAY    m_overlay;
    bool                m_overlayInView = false;
    bool                m_detached = false;

    std::future<void>                m_job;
    std::atomic<bool>                m_running{ false };
    bool                             m_discard = false;   ///< the board changed while the job ran
    std::shared_ptr<nlohmann::json>  m_result;     ///< written by the worker, read after it ends
    nlohmann::json                   m_request;    ///< the request of the running job
    nlohmann::json                   m_queued;     ///< a probe asked while the job runs (null: none)
    wxTimer                          m_poll;
};

#endif
