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
 * @file si_wave.h
 * Reflections and crosstalk on a routed net in the time domain (the web editor's sim/si-wave.ts, line for line): the
 * net read out as transmission lines (si_topology) solved by the method of characteristics (Bergeron), the parts and
 * the pins' packages as companion models (backward Euler), and the driver and receivers from their IBIS models (the
 * pullup and pulldown V-I tables switched by the [Ramp], the clamps, C_comp and the package) or, without one, the
 * interface's usual CMOS pin.  The answer is the waveform at every receiver with its delay, overshoot, undershoot,
 * ringback and settling against the input thresholds, and the crosstalk the tracks of other nets beside it put on
 * it, each aggressor simulated the same way and coupled by the coefficients a 2D field solve gives.
 */

#ifndef SI_WAVE_H
#define SI_WAVE_H

#include <map>
#include <optional>
#include <string>
#include <vector>

#include "si_topology.h"

namespace ANALYSIS
{

struct CURVE
{
    std::vector<double> V, I;
};

struct ODT
{
    double R = 0, to = 0;
};

struct PIN_MODEL
{
    std::string          name;
    bool                 ibis = false;   ///< from an IBIS model, else the interface's default pin
    double               vdd = 3.3, ccomp = 0, rpkg = 0, lpkg = 0, cpkg = 0;
    std::optional<CURVE> pullup, pulldown, gndClamp, powerClamp;
    std::optional<double> ron;
    double               rise = 1e-9, fall = 1e-9;
    double               vih = 0, vil = 0;
    double               rref = 50, vref = 0, vmeas = 0;
    std::optional<ODT>   odt;
    std::string          type;
    std::vector<std::string> notes;
};

struct PIN_SPEC
{
    struct IBIS
    {
        std::string text, file, component, model, pin;
    };

    std::optional<IBIS>   ibis;
    std::optional<double> vdd, ron, rise_ns, c_pf, vih, vil, odt, odt_to;
    std::string           corner;   ///< "typ", "min", "max" or "" (the run's)
};

using PIN_MODELS = std::map<std::string, PIN_SPEC>;

/// The usual pin of a net's interface: supply, output resistance, edge, C_comp, thresholds and termination.
struct IFACE
{
    std::string           name;
    double                vdd = 3.3, ron = 30, rise = 1e-9, c = 3;
    std::optional<double> vih, vil, odt, odtTo;
};

IFACE     IfaceDefaults( const std::string& aNet );
PIN_MODEL DefaultPin( const std::string& aName, const PIN_SPEC& aSpec, const IFACE& aIface );
PIN_MODEL IbisPin( const std::string& aName, const PIN_SPEC& aSpec, const std::string& aPadNumber,
                   const PIN_MODEL& aFallback );

/// USB nets that are not the data pair: configuration, sideband, power, ID and the switches.
extern const char* USB_SLOW_RE;

struct WAVE_OPTIONS
{
    std::string              net, driver;
    std::vector<std::string> receivers;
    PIN_MODELS               models;
    std::optional<double>    freq;       ///< a clock at this frequency (Hz), else a pulse
    std::optional<double>    duration;   ///< simulated time after the first edge, s
    bool                     crosstalk = true;
    std::vector<std::string> aggressors;
    bool                     hasAggressors = false;
    std::optional<int>       maxAggressors;
    std::string              corner = "typ";
    std::optional<double>    dt;
};

struct RX_RESULT
{
    std::string           pin, model;
    std::optional<double> delayRise, delayFall;   ///< ns
    double                routeNs = 0, routeMm = 0;
    int                   vias = 0;
    double                overshoot = 0, undershoot = 0;
    std::optional<double> ringback, ringbackFall;
    std::optional<double> settle;
    bool                  monotonic = true;
    double                vmax = 0, vmin = 0;
    std::optional<double> crosstalkMv;
    bool                  ok = true;
};

struct XTALK_RESULT
{
    std::string aggressor, layer;
    double      coupledMm = 0, gapMm = 0, kb = 0, kf = 0, nextMv = 0, fextMv = 0, atReceiverMv = 0;
    PT          at;
};

struct WAVE_FINDING
{
    std::string       level, rule, text, pin;
    std::optional<PT> at;
};

struct WAVE_SERIES
{
    std::string         name;
    std::vector<double> v;
    bool                dashed = false;
};

struct WAVE_RESULT
{
    std::string              net;
    std::vector<std::string> nets;

    struct
    {
        std::string           pin, model, source;
        double                vdd = 0, rise = 0, fall = 0;   ///< V, ns
        std::optional<double> ron;
    } driver;

    std::vector<RX_RESULT>    receivers;
    std::vector<XTALK_RESULT> crosstalk;

    struct LINE
    {
        std::string what, layer;
        double      len = 0, z0 = 0, tdPs = 0;
    };
    std::vector<LINE> lines;
    std::vector<NET_SECTION> sections;   ///< the net's sections in the order the signal meets them

    struct STUB
    {
        std::string at;
        double      len = 0, tdPs = 0, z0 = 0;
    };
    std::vector<STUB> stubs;

    struct
    {
        std::vector<double>      t;   ///< ns
        std::vector<WAVE_SERIES> series;
        double                   vih = 0, vil = 0, vdd = 0;
    } waves;

    bool                xtalkWave = false;
    std::vector<double> xtalkT, xtalkV;   ///< ns, V

    std::vector<WAVE_FINDING> findings;
    bool                      ok = true;
    double                    dtPs = 0;
    std::vector<std::string>  notes;
};

WAVE_RESULT              SiWaveform( const PHYSICS& aPhys, const WAVE_OPTIONS& aOptions );
std::vector<std::string> WaveSummary( const WAVE_RESULT& aResult );

// ---------------------------------------------------------------- the solver, for the channel and DDR engines

/// The pin models a run takes for a pin: its own, its part's or the "*" entry.
const PIN_SPEC& SpecFor( const PIN_MODELS& aModels, const TPIN& aPin );
PIN_MODEL       ModelFor( const TPIN& aPin, const PIN_SPEC& aSpec, const std::string& aNet, const std::string& aCorner );

} // namespace ANALYSIS

#endif
