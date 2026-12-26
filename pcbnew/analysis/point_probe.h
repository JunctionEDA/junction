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
 * @file point_probe.h
 * Point Analysis: everything the board's analyses can say about one point of it (Inspect > Analyze Point, the web
 * editor's point-probe panel, MCP simulate_power mode "point").  The point is found on the board's copper (a pad, a
 * via, a track or arc, a zone fill, else the bare board) and then read through the solvers that already exist:
 *
 *   stackup    StackupOf / TraceOn: the copper's thickness and height, the reference plane(s) under it and the pour
 *              that is really there, er and loss tangent, microstrip / stripline / coplanar, and how solid the
 *              reference is in a short window round the point;
 *   line       Z0 (Zdiff for half of a pair) as si_topology solves it, er_eff, delay, R per mm from copper's
 *              resistivity at the copper's temperature, L = Z0 sqrt(er_eff) / c and C = sqrt(er_eff) / (Z0 c) per mm;
 *   dc         IrDrop of the probed net only: the voltage here, the drop from the source, the current through this
 *              copper and its density, the IPC-2221 limit for a 10 K rise;
 *   thermal    ThermalMap (coupled with the rails' Joule heat): the copper's temperature here;
 *   si         NetTopology / PickEnds / PathDelay: the driver, the receivers, the length and flight time from the driver,
 *              the nearest return via and the reference gaps crossed so far;
 *   profile    V, I, T (and Z0) along the net's copper from its source (or driver) through the point to the far end.
 *
 * Loads and rail currents the request leaves out come from design_inputs (the parts' datasheets, typical figures):
 * those carry their source and estimated: true in "values".  Nothing is made up: what cannot be solved is left out.
 *
 * Request and answer: /mnt/project-files/point-analysis/spec.md (kind "point_probe" in analysis_json.cpp).
 */

#ifndef POINT_PROBE_H
#define POINT_PROBE_H

#include <functional>

#include <nlohmann/json.hpp>

#include "board_physics.h"
#include "thermal_map.h"

namespace ANALYSIS
{

/// How a request's thermal options read (analysis_json.cpp's "thermal" parser, so both read the same keys).
using THERMAL_OPTIONS_READER = std::function<THERMAL_OPTIONS( const nlohmann::json& )>;

/**
 * Analyse one point of the board.
 *
 *   { kind: "point_probe", x, y (mm, Y down), layer?, item? (uuid), net? (override), current? (A, the net's total),
 *     analyses?: ["dc", "thermal", "si"], auto?: true, profile?: true, ambient_c?: 25,
 *     source?, loads?, volts? (as ir_drop takes them), facts? (design_inputs' datasheet facts) }
 *
 * @param aThermalOptions reads the thermal solve's options from a "thermal" request; empty: only ambient_c and
 *                        the probed rail are used.
 * @return the answer of the spec ({ ok, at, item, net, stackup, line, dc, thermal, si, profile, values, assumed,
 *         notes }), or { error } when the point cannot be read.
 */
nlohmann::json PointProbe( const PHYSICS& aPhys, const nlohmann::json& aRequest,
                           const THERMAL_OPTIONS_READER& aThermalOptions = {} );

/// A value of a LAYER_MAP at a point (the cell under it, else the nearest filled cell next to it); NaN when none.
double MapAt( const std::vector<LAYER_MAP>& aMaps, const std::string& aLayer, double aX, double aY );

} // namespace ANALYSIS

#endif
