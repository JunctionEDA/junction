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
 * @file board_extras.h
 * Two small board tools shared by the desktop, the web editor and the MCP:
 *
 * - Edit > Align Vias and Holes to Part Centres (EasyEDA's "align vias/mounting holes with the centre points of
 *   components"): each selected via or mounting hole moves onto the centre of the part it sits over (the smallest
 *   part whose body holds it), or onto the one selected part; on both axes, or only X or only Y.  A part's centre
 *   is the middle of its pads, else its origin.
 * - The board's areas (kind "board_areas", Inspect > Board Statistics): board, copper and exposed copper (left open
 *   by the solder mask, which a surface finish such as ENIG is priced by), from ComputeBoardStatistics.
 */

#ifndef BOARD_EXTRAS_H
#define BOARD_EXTRAS_H

#include <functional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>
#include <math/vector2d.h>

class BOARD;
class BOARD_ITEM;
class FOOTPRINT;

namespace ANALYSIS
{

struct CENTRE_MOVE
{
    BOARD_ITEM* item = nullptr;
    FOOTPRINT*  part = nullptr;     ///< the part it lines up with
    VECTOR2I    delta;
};

struct CENTRE_SKIP
{
    BOARD_ITEM* item = nullptr;
    std::string reason;
};

/// A via, or a footprint that is a mounting hole (only holes, or a MountingHole footprint).
bool IsHoleItem( const BOARD_ITEM* aItem );

/// The middle of a part's pads (its origin when it has none).
VECTOR2I PartCentre( const FOOTPRINT* aPart );

/**
 * Plan the moves: aAxis is "both", "x" or "y".  aTarget, when given, is the part every item lines up with; else
 * each item takes the smallest other part whose body (courtyard, else its box) holds it.
 */
void PlanAlignToCentres( const BOARD* aBoard, const std::vector<BOARD_ITEM*>& aItems, FOOTPRINT* aTarget,
                         const std::string& aAxis, std::vector<CENTRE_MOVE>& aMoves,
                         std::vector<CENTRE_SKIP>& aSkipped );

/// kind "align_centres": {ids, target?, axis?} answers {moves: [{id, dx, dy, part}], skipped: [{id, reason}]}.
nlohmann::json AlignCentresJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// kind "board_areas": {subtract_holes?, subtract_holes_from_copper?} answers the areas in mm².
nlohmann::json BoardAreasJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif // BOARD_EXTRAS_H
