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
 * @file thermal_3d.h
 * 3D thermal simulation of a board and its parts (Inspect > 3D Thermal Simulation, kind "thermal3d").
 *
 * The board is cut into a rectilinear grid that is finer round the parts that make heat.  Every copper layer
 * is a slab of its own thickness whose conductivity follows how much of each cell its copper covers; the
 * dielectrics sit between; via and plated-hole barrels conduct through them.  Every part stands on the board as
 * a body from its Height field, 3D model or class, with a package model inside: the die on its paddle or
 * substrate, the lead frame, the solder joints, the standoff air.  Heat goes into the die (or the body of a
 * passive), and the copper of supply nets adds its Joule heat from the DC drop.  Faces lose heat to the air by
 * natural or forced convection and radiation; a heatsink, a cold plate, a clamp or an insulated face replaces
 * that where asked.
 *
 * Answers: each part's junction, case and board temperature, its junction-to-ambient, -case and -board
 * resistances and where its heat goes, the coupling between parts (K/W) with what-if powers, maps of every
 * layer and of both surfaces, sections, profiles, sweeps, and the whole field for ParaView.
 */

#ifndef THERMAL_3D_H
#define THERMAL_3D_H

#include "board_physics.h"
#include "body_clearance.h"

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

/// What the solve reads off the board (on the thread that owns it); the solve itself needs no board.
struct THERMAL3D_INPUT
{
    std::unique_ptr<PHYSICS> phys;
    std::vector<BODY_PART>   bodies;
    double                   total = 0;   ///< the board's thickness, mm
    bool                     totalAssumed = false;
};

THERMAL3D_INPUT Thermal3dRead( const BOARD* aBoard );

/// Solve from what was read: the request's options in, the answer as JSON (throws ANALYSIS_ERROR).
nlohmann::json Thermal3dSolve( const THERMAL3D_INPUT& aIn, const nlohmann::json& aRequest );

/// Run kind "thermal3d" on the board: the request's options in, the answer as JSON (throws ANALYSIS_ERROR).
nlohmann::json Thermal3dJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// The package class a part is modelled as, from its library name, value and pads:
/// "chip", "leaded", "exposed_pad", "bga", "bare_die", "tht", "module" or "body".
std::string Thermal3dPackageClass( const std::string& aLib, const std::string& aRef, int aPads, bool aAllThruHole,
                                   bool aHasExposedPad );

} // namespace ANALYSIS

#endif
