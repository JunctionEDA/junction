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

#include <map>
#include <memory>
#include <vector>

#include <kiid.h>
#include <math/vector2d.h>
#include <wx/string.h>

#include <analysis/net_states.h>
#include <sim/sim_types.h>

class SCH_EDIT_FRAME;
class SCH_SHEET_PATH;
class SPICE_SIMULATOR;
class SPICE_CIRCUIT_MODEL;


/**
 * The current in one wire segment of a net, as the wire-current solver gives it.
 *
 * The magnitude is |current|; the flow runs from start to end when Flow() is positive.  NaN
 * means the solver had no value for the segment (for instance a pin current ngspice did not save).
 */
struct SIM_LIVE_SEGMENT
{
    KIID     wire;
    VECTOR2I start;
    VECTOR2I end;
    double   current = 0.0;
    int      dir = 1;

    /// +1 when the current flows from start to end, -1 the other way, 0 when there is none.
    int Flow() const
    {
        if( !( current == current ) || current == 0.0 )
            return 0;

        return ( current > 0 ? 1 : -1 ) * ( dir >= 0 ? 1 : -1 );
    }
};


/// One state a net can be in (common/analysis/net_states.h), written for the readout and the probe list.
struct SIM_LIVE_NET_STATE
{
    wxString name;   ///< "U1 PB7 drives high", "Pulled up by R4 to +3V3"
    wxString value;  ///< "3.30 V", "~34.7 mV", "floating", "0 V to 1.09 V"
    wxString reads;  ///< "reads 1", "U1 PB7 1, U2 SDA undefined"
    wxString detail; ///< its conditions and where its figures came from, one per line
    bool     now = false;       ///< agrees with the run's voltage at the cursor
    bool     estimated = false; ///< a typical figure went into it
};


/// A part whose model was estimated (no Sim.* fields), and where the estimate came from.
struct SIM_LIVE_ESTIMATE
{
    wxString ref;
    wxString source; ///< "datasheet p.N" or "typical values"
};


/**
 * Runs ngspice for the Simulate pane and answers the canvas probes.
 *
 * This is the only place the live simulation mode talks to the simulator, the netlist exporter
 * and the shared simulation core (model estimator, wire-current solver).  Every value it returns
 * comes from ngspice vectors or from the core's solvers; it never makes one up.
 */
class SIM_LIVE_ENGINE
{
public:
    explicit SIM_LIVE_ENGINE( SCH_EDIT_FRAME* aFrame );
    ~SIM_LIVE_ENGINE();

    /**
     * Write the netlist and start ngspice in the background.
     *
     * @param aCommand is the analysis (".tran 1u 1m", ...); empty uses the schematic's directive.
     * @param aEstimate asks the netlister to estimate models for parts that have none.
     * @param aError receives what went wrong, in words the user can act on.
     */
    bool Start( const wxString& aCommand, bool aEstimate, wxString* aError );

    /// @return true while the run that Start() began is still going.
    bool IsRunning();

    void Stop();

    /**
     * Check on the run.  Once it has finished, read its results and return true (once).
     */
    bool PollFinished();

    /// Forget the results (the schematic changed, or the pane was closed).
    void Clear();

    bool            HasResults() const { return m_hasResults; }
    bool            IsBusy() const { return m_started; }
    SIM_TYPE        GetSimType() const { return m_simType; }
    const wxString& GetCommand() const { return m_command; }
    const wxString& GetLastError() const { return m_lastError; }

    /// The x axis (time, frequency or sweep values).  Empty for an operating point.
    const std::vector<double>& GetXAxis() const { return m_xAxis; }

    /// Number of points a cursor index can address (1 for an operating point).
    int GetPointCount() const;

    /// The unit of the x axis ("s", "Hz", "V" or "A"), empty for an operating point.
    wxString GetXUnits() const;

    /**
     * A signal's values over the x axis: real values, or magnitudes for AC and noise.
     *
     * @param aSignal is a KiCad signal name such as "V(/out)", "I(R1)", "I(q1:c)" or "P(R1)".
     */
    bool GetSignal( const wxString& aSignal, std::vector<double>& aValues );

    /// The value of a signal at a cursor index.
    bool GetValue( const wxString& aSignal, int aIndex, double* aValue );

    /// "V(<spice net>)" for a schematic net name.
    static wxString NetSignal( const wxString& aNetName );

    /**
     * The ngspice signal carrying the current into a pin of a part, and the sign that turns it
     * into "current flowing from the net into the part at that pin".
     */
    bool PinSignal( const wxString& aRef, const wxString& aPinNumber, wxString* aSignal, double* aSign ) const;

    /// "P(<spice item>)" for a part, empty when it has no dissipation vector.
    wxString PowerSignal( const wxString& aRef ) const;

    /// The current into each pin on a net ("R1:1" -> amps), at a cursor index.
    std::map<wxString, double> PinCurrents( const SCH_SHEET_PATH& aSheet, const wxString& aNet, int aIndex );

    /// The current in every wire segment of a net on a sheet, at a cursor index.
    std::vector<SIM_LIVE_SEGMENT> WireCurrents( const SCH_SHEET_PATH& aSheet, const wxString& aNet, int aIndex );

    /**
     * The signed current (positive from start to end) of one wire segment at every point.
     */
    bool SegmentCurrentSeries( const SCH_SHEET_PATH& aSheet, const wxString& aNet, const KIID& aWire,
                               std::vector<double>& aValues );

    /// @return true when the part's model was estimated, with where the estimate came from.
    bool IsEstimated( const wxString& aRef, wxString* aSource = nullptr ) const;

    const std::vector<SIM_LIVE_ESTIMATE>& GetEstimates() const { return m_estimates; }

    /**
     * The states a net can be in: each driver high or low, released (its pull or divider, or floating), an MCU
     * GPIO's internal pulls, contention, what each input reads, an analog range.  The one the run is in at the
     * cursor index is marked.  Static: it needs no run.  Empty, with aNote saying why, when it cannot be known.
     */
    std::vector<SIM_LIVE_NET_STATE> NetStates( const wxString& aNet, int aIndex, wxString* aNote = nullptr );

    /// Forget the net states (the schematic changed).
    void ClearNetStates() { m_stateInputs.clear(); }

    /// A value with an SI prefix and 3 significant digits, such as "1.20 mA".
    static wxString FormatValue( double aValue, const wxString& aUnit );

    /// The unit of a signal by its name ("V", "A" or "W"), or for AC its magnitude unit.
    static wxString UnitOf( const wxString& aSignal );

private:
    void collectResults();
    void buildPinMap();
    void applyOperatingPoint();

    struct PIN_SIGNAL
    {
        wxString signal;
        double   sign = 1.0;
    };

    SCH_EDIT_FRAME*                      m_frame;
    std::shared_ptr<SPICE_SIMULATOR>     m_simulator;
    std::shared_ptr<SPICE_CIRCUIT_MODEL> m_circuitModel;

    bool     m_started = false;
    bool     m_hasResults = false;
    int      m_idlePolls = 0;
    SIM_TYPE m_simType = ST_UNKNOWN;
    wxString m_command;
    wxString m_plotName;   ///< The ngspice plot this engine made, destroyed on the next run
    wxString m_plotBefore; ///< The current plot when the run started
    wxString m_lastError;

    std::vector<double>                     m_xAxis;
    std::map<wxString, std::vector<double>> m_cache;
    std::map<wxString, PIN_SIGNAL>          m_pinSignals; ///< "R1:1" -> signal
    std::map<wxString, wxString>            m_itemNames;  ///< "R1" -> ngspice item name
    std::vector<SIM_LIVE_ESTIMATE>          m_estimates;
    std::map<wxString, NET_STATE_INPUT>     m_stateInputs; ///< net -> the net-state solver's input
};
