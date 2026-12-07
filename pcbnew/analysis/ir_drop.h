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
 * @file ir_drop.h
 * DC power integrity of one supply net: how far its voltage sags from the source to every load, and how densely the
 * current crowds in its copper.
 *
 * The net's copper is a resistor network.  Every copper layer is cut into square cells (chosen so the problem stays
 * near 150 000 unknowns); a cell's share of copper (pours, pads, wide tracks and via rings, sampled 3 x 3 inside it)
 * sets the conductance to its neighbours, sigma t min(cover), so a strip of n cells across conducts sigma t n whatever
 * its length.  A track narrower than four cells is a resistor of its own, rho L / (w t), between the copper it joins.
 * A via or plated hole joins the layers it passes with its barrel, rho l / (pi (d + tp) tp).  Copper's resistivity is
 * 1.724e-8 ohm m at 20 C with +0.393 % per kelvin.  The source pins hold the net's voltage, each load pin draws its
 * share of the current, and the network is solved with preconditioned conjugate gradients.
 *
 * A line-for-line port of server/web/domains/pcb/sim/ir-drop.ts, so the desktop and the web give the same answer.
 */

#ifndef IR_DROP_H
#define IR_DROP_H

#include <functional>

#include "board_physics.h"

namespace ANALYSIS
{

struct IR_OPTIONS
{
    std::string                         net;
    std::vector<std::string>            source;   ///< "U2.5" or "U2"; empty: a regulator's output, else the connector
    double                              volts = -1;
    std::vector<std::pair<std::string, double>> loads;   ///< part or pin -> A
    double                              current = -1;    ///< total A when loads is empty (1)
    double                              cell = -1;
    double                              plating = 0.025;
    double                              tempC = 25;
    double                              maxDropPct = 3;
    double                              riseC = 10;
    /// the copper's own temperature where it is (the thermal map couples the two)
    std::function<double( int aLayer, double x, double y )> tempAt;
};

struct IR_LOAD
{
    std::string pad, ref;
    double      amps = 0, volts = 0, dropMv = NAN, dropPct = NAN;
    PT          at;
};

struct IR_TRACK
{
    PT          at;
    std::string layer;
    double      width = 0, length = 0, amps = 0, jAmm2 = 0, limitA = 0, dropMv = 0;
    bool        over = false;
};

struct IR_VIA
{
    PT     at;
    double amps = 0, limitA = 0, drill = 0;
    bool   over = false;
};

struct IR_SEGMENT
{
    std::string layer;
    int         li = 0;
    double      x1, y1, x2, y2, w, mv1, mv2, j, p;
};

struct IR_HEAT_POINT
{
    int    li = 0;
    double x = 0, y = 0, w = 0;
};

struct IR_RESULT
{
    bool                     ok = true;
    std::string              net;
    double                   volts = 0, current = 0;
    std::vector<std::string> source;
    std::vector<IR_LOAD>     loads;
    int                      worst = -1;   ///< index into loads
    bool                     hasPeak = false;
    double                   peakAmm2 = 0, peakAperMm = 0;
    PT                       peakAt;
    std::string              peakLayer;
    std::vector<IR_TRACK>    tracks;
    std::vector<IR_VIA>      vias;
    double                   powerMw = 0;
    double                   cellMm = 0;
    int                      unknowns = 0, iterations = 0;
    double                   residual = 0;
    std::vector<std::string> assumed, notes;
    std::vector<FINDING>     findings;
    std::vector<LAYER_MAP>   drop;      ///< mV below the source, per layer
    std::vector<LAYER_MAP>   density;   ///< A/mm2, per layer
    std::vector<LAYER_MAP>   heat;      ///< W per cell, per layer (what the thermal map heats the board with)
    std::vector<IR_SEGMENT>  segments;
    std::vector<IR_HEAT_POINT> heatPoints;
    double                   resistivity = 0;
    double                   copperMaxC = NAN;

    const IR_LOAD* Worst() const { return worst >= 0 ? &loads[worst] : nullptr; }
};

IR_RESULT IrDrop( const PHYSICS& aPhys, const IR_OPTIONS& aOptions );

/// The supply nets with copper, highest voltage first (what the dialog offers first).
std::vector<std::string> SupplyNets( const PHYSICS& aPhys );

/// A few sentences for the top of the answer.
std::vector<std::string> IrSummary( const IR_RESULT& aRes );

/// The layer a map shows best: the one with the most of the net's copper.
std::string IrBestLayer( const IR_RESULT& aRes );

/// The range a map's colours span: the drop over every layer; the density up to its 99.5th percentile.
void IrRange( const IR_RESULT& aRes, bool aDensity, double& aLo, double& aHi );

} // namespace ANALYSIS

#endif
