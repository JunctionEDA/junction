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
 * @file pdn_ac.h
 * AC impedance of a supply's power delivery network as its load sees it, against a target impedance, with the
 * decoupling capacitors it would take to meet the target.
 *
 * A lumped model, solved at 40 points a decade from 10 kHz to 1 GHz: the regulator (R + j w L), each capacitor from
 * the net to ground (ESR + j w (ESL + mounting + spreading) + 1 / (j w C), ESL by package, ESR from the usual MLCC
 * curve, an ESR or ESL field winning), and the plane pair's capacitance, all in parallel.  The suggestion adds, one at
 * a time, the standard MLCC that removes the most violation, mounted as the board's own capacitors are.
 *
 * A line-for-line port of server/web/domains/pcb/sim/pdn-ac.ts, so the desktop and the web give the same answer.
 */

#ifndef PDN_AC_H
#define PDN_AC_H

#include <optional>

#include "board_physics.h"

namespace ANALYSIS
{

struct PDN_ADD
{
    std::string value;
    std::string package;
    int         count = 1;
};

struct PDN_OPTIONS
{
    std::string           net;
    std::optional<double> targetOhm, volts, ripplePct, transientA, vrmR, vrmLnH, fMin, fMax;
    std::string           load;
    bool                  suggest = true;
    std::vector<PDN_ADD>  add;
};

struct PDN_CAP
{
    std::string ref, package;
    double      valueF = 0, esr = 0, eslNh = 0, mountNh = 0, spreadNh = 0, srfHz = 0, distanceMm = 0;
    PT          at;
};

struct PDN_PLANE
{
    std::string layer, ground;
    double      hMm = 0, er = 0, areaMm2 = 0, cNf = 0;
};

struct PDN_OVER
{
    double fromHz = 0, toHz = 0, peakOhm = 0, atHz = 0;
};

struct PDN_SUGGESTION
{
    std::string value, package, why;
    int         count = 0;
};

struct PDN_RESULT
{
    std::string                 net;
    double                      volts = 0, targetOhm = 0, fMax = 0;
    std::vector<std::string>    load;
    std::optional<PDN_PLANE>    plane;
    std::vector<PDN_CAP>        caps;
    std::vector<double>         freqs, z;
    std::optional<std::vector<double>> zAfter;
    bool                        ok = true;
    std::vector<PDN_OVER>       over;
    std::vector<std::pair<double, double>> peaks;   ///< (at Hz, ohm)
    std::vector<PDN_SUGGESTION> suggestions;
    std::optional<bool>         okAfter;
    std::vector<std::string>    notes;
};

/// "100n", "4.7uF", "10 µF", "4u7", "1e-6": farads; nullopt when it is not a capacitance.
std::optional<double> ParseCap( const std::string& aValue );

PDN_RESULT PdnAc( const PHYSICS& aPhys, const PDN_OPTIONS& aOptions );

/// "1.2 MHz" / "850 kHz", as the web prints a frequency.
std::string PdnHz( double aHz );

} // namespace ANALYSIS

#endif
