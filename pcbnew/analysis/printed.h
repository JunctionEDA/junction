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
 * @file printed.h
 * Printed electronics (Tools > Printed Electronics...): conductive ink printed in layers on a film with no core
 * between them, so wherever two nets' traces on different conductive layers cross, a patch of printed dielectric
 * must lie between them.  Line for line from the web editor's tools/pcb-tools/printed.ts.
 *
 * The project turns the mode on in junction.printed_electronics of the .kicad_pro:
 *   { "enabled": true, "dielectric_layer": "User.1", "margin": 0.5 }
 * after which the assembly checks (dfa crossover_dielectric) report the crossings no patch covers.
 *
 * A crossing is two copper tracks, arcs (as their chord) or graphic copper lines of different nets on different
 * layers whose centre lines cross.  It is covered when a filled rectangle, polygon or circle, or a zone, on the
 * dielectric layer holds the square of half-size (wider trace / 2 + margin) round the crossing point.
 */

#ifndef PRINTED_H
#define PRINTED_H

#include <array>
#include <functional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

struct PRINTED_SETTINGS
{
    bool        enabled = false;
    std::string layer = "User.1";
    double      margin = 0.5;
};

/// The project's settings from its .kicad_pro JSON (the whole file, parsed); defaults where it says nothing.
PRINTED_SETTINGS PrintedSettings( const nlohmann::json& aProject );

struct CROSSING
{
    double                     x = 0, y = 0;
    std::array<std::string, 2> layers, nets, ids;
    double                     half = 0;   ///< half-size of the patch that covers it with the margin
    bool                       covered = false;
};

/// Every crossing of two nets' copper on different layers, and whether the dielectric covers it.
std::vector<CROSSING> Crossovers( const BOARD* aBoard, const PRINTED_SETTINGS& aSettings );

struct PATCH
{
    double x0, y0, x1, y1;   ///< mm, rounded outwards to 0.1 um
};

/// Filled rectangles on the dielectric layer over the crossings no patch covers (crossings closer than a patch
/// share one), and the crossings they cover.
std::vector<PATCH> DielectricPatches( const BOARD* aBoard, const PRINTED_SETTINGS& aSettings,
                                      std::vector<CROSSING>* aOpen = nullptr );

/// JavaScript's Number.prototype.toFixed (ties away from zero on the exact binary value).
std::string ToFixed( double v, int aDigits );

} // namespace ANALYSIS

#endif
