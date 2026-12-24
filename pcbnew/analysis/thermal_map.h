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
 * @file thermal_map.h
 * The board's steady temperature: a thermal map of every copper layer from the heat the parts give off and the Joule
 * heat of the supply nets' copper, solved through the stackup, coupled both ways with the DC voltage drop (copper's
 * resistance rises 0.393 % per kelvin, so a hot rail drops more, and drops more heat).
 *
 * The board is cut into square cells inside its Edge.Cuts outline, one node per copper layer and cell.  A node's sheet
 * conductance is its copper's (k_cu t_cu times the share of the cell every net's copper covers) plus half of the
 * dielectric's above and below it in-plane (k 0.8 W/m K); adjacent layers join through the dielectric (k 0.3 W/m K)
 * and every barrel in the cell.  Both faces lose heat to the air by natural convection (or airflow) and radiation from
 * solder mask (emissivity 0.9), refreshed from the solution until it settles.
 *
 * A line-for-line port of server/web/domains/pcb/sim/thermal.ts.
 */

#ifndef THERMAL_MAP_H
#define THERMAL_MAP_H

#include "ir_drop.h"

namespace ANALYSIS
{

struct THERMAL_RAIL
{
    std::string net;
    double      current = -1;   ///< A; or loads
    std::vector<std::pair<std::string, double>> loads;
    std::vector<std::string> source;
    double      volts = -1;
    double      cell = -1;
};

struct THERMAL_OPTIONS
{
    std::vector<std::pair<std::string, double>> powers;   ///< part -> W (else its Power field)
    std::vector<THERMAL_RAIL>                    rails;
    double                                       ambientC = 25;
    double                                       airflowMs = 0;
    double                                       hTop = -1, hBottom = -1;
    std::vector<std::pair<std::string, double>> limits;   ///< part -> C (else its Max Temp field)
    std::vector<std::pair<std::string, double>> thetaJb;  ///< part -> K/W (else its Theta JB field)
    double                                       boardMaxC = 105;
    double                                       cell = -1;
    double                                       plating = 0.025;
    bool                                         couple = true;
};

struct THERMAL_PART
{
    std::string ref, value;
    double      watts = 0;
    std::string powerFrom;   ///< "given", "field", "regulator", "none"
    double      boardC = 0, junctionC = NAN, thetaJb = NAN;
    double      tempC = 0, maxC = 0, marginC = 0;
    bool        over = false;
    PT          at;
};

struct THERMAL_HOTSPOT
{
    double      c = 0;
    PT          at;
    std::string layer, nearRef;
    double      copperW = NAN;
};

struct THERMAL_RAIL_OUT
{
    std::string              net;
    double                   currentA = 0;
    std::vector<std::string> source;
    double                   dropMvCold = 0, dropMv = 0, dropPct = 0, powerMwCold = 0, powerMw = 0, copperMaxC = 0;
    bool                     ok = true;
};

struct THERMAL_RESULT
{
    bool        ok = true;
    double      ambientC = 25;
    double      maxC = 0;
    PT          maxAt;
    std::string maxLayer;
    std::vector<THERMAL_PART>     parts;
    std::vector<THERMAL_HOTSPOT>  hotspots;
    std::vector<THERMAL_RAIL_OUT> rails;
    double partsW = 0, copperW = 0, totalW = 0, toAirTopW = 0, toAirBottomW = 0;
    double hTop = 0, hBottom = 0, airflowMs = 0;
    int    couplingIterations = 0;
    bool   settled = false;
    double cellMm = 0;
    int    unknowns = 0, iterations = 0;
    std::string stackup;
    std::vector<FINDING>     findings;
    std::vector<std::string> assumed, notes;
    std::vector<LAYER_MAP>   maps;   ///< C
};

THERMAL_RESULT ThermalMap( const PHYSICS& aPhys, const THERMAL_OPTIONS& aOptions );

std::vector<std::string> ThermalSummary( const THERMAL_RESULT& aRes );

/// "0.5W", "500 mW", "1/4W", "0.25" as watts; < 0 when it does not read.
double ParseWatts( const std::string& aText );
/// "125", "125C", "-40~+85°C" as the upper temperature; NaN when it does not read.
double ParseMaxTemp( const std::string& aText );

} // namespace ANALYSIS

#endif
