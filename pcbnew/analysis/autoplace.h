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
 * @file autoplace.h
 * Tools > External Plugins > Auto Place Footprints: component placement by heuristics, the way a person lays a
 * board out.  Line for line from the web editor's router/place.ts.
 *
 *   1. every functional group (a regulator with its passives, an MCU with its decoupling and crystal) is laid out
 *      on its own as a tight block round its anchor part, each small part as close as it legally fits to the pin it
 *      serves;
 *   2. the blocks are rigid pieces: pinned parts and edge connectors go first, the rest largest first where their
 *      connections to what is already down are shortest, in four rotations, then each is revisited twice.
 *
 * Nets that reach everywhere (ground, rails) do not pull.  Pure: reads the board, returns positions.
 */

#ifndef AUTOPLACE_H
#define AUTOPLACE_H

#include <array>
#include <optional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>
#include <layer_ids.h>

class BOARD;
class PCB_SHAPE;
class FOOTPRINT;

namespace ANALYSIS
{

using BOX4 = std::array<double, 4>;

struct PLACE_SPEC
{
    std::string           ref, group, near_, side, edge;   ///< side "front"/"back"; edge "left"/"right"/"top"/"bottom"
    bool                  fixedFlag = false;              ///< fixed: true (stays where it is)
    bool                  fixedAt = false;                ///< fixed: { x, y, rot? }
    double                fx = 0, fy = 0;
    std::optional<double> frot, rot;
    bool                  anchor = false;
};

struct PLACE_OPTIONS
{
    std::vector<PLACE_SPEC> footprints;
    std::optional<BOX4>     outline;
    double                  spacing = 0.5;
    double                  grid = 0;
    bool                    fit = false;
    double                  maxFill = 0;
    int                     seed = 0;   ///< != 0: the free blocks go down in a jittered order (Layout Candidates)
};

struct PLACEMENT
{
    std::string ref, id, side, group;
    double      x = 0, y = 0, rot = 0;
};

struct PLACE_SCORE
{
    double                                           ratsnest = 0, area = 0;
    int                                              overlaps = 0, courtyardClashes = 0, outside = 0;
    std::vector<std::pair<std::string, std::string>> clashes;
    std::vector<std::string>                         outsideRefs;
};

struct PLACE_GROUP
{
    std::string              name, anchor;
    std::vector<std::string> refs;
    BOX4                     box;
};

struct PLACE_RESULT
{
    std::vector<PLACEMENT>   placements;
    PLACE_SCORE              score;
    double                   fill = 0;
    BOX4                     outline;
    bool                     outlineFromBoard = false;
    std::vector<PLACE_GROUP> groups;
    std::vector<std::string> unknown, turned;
    nlohmann::json           motionSensors;   ///< null when the board has none
};

PLACE_OPTIONS PlaceOptions( const nlohmann::json& aRequest );
PLACE_RESULT  Autoplace( const BOARD* aBoard, const PLACE_OPTIONS& aOptions );

/// Lower is better: a clash or a part off the board counts like 50 mm of ratsnest, the area a little.
double PlacementCost( const PLACE_SCORE& aScore );

struct PLACE_CANDIDATE
{
    int          rank = 0;
    std::string  choice;
    PLACE_RESULT result;
    double       cost = 0;
};

/// The placement run 2 to 8 ways round the options (spacing and fill changed), best first.
std::vector<PLACE_CANDIDATE> PlaceCandidates( const BOARD* aBoard, const PLACE_OPTIONS& aBase, int aCount );

nlohmann::json PlaceResultJson( const PLACE_RESULT& aResult );

/// { "kind": "autoplace", "footprints"?, "outline"?, "spacing"?, "grid"?, "fit"?, "maxFill"?, "candidates"? }
/// The board outline as the web finds it (pcb-tools boardOutline): Edge.Cuts drawings chained into loops, the largest
/// one (empty when none closes). Returns whether the board has any Edge.Cuts drawing.
/// A footprint's courtyard loops on one side as the web chains them (pcb-tools courtyards(): drawings 0.02 mm apart,
/// circles as 32 points).
std::vector<std::vector<std::array<double, 2>>> CourtyardLoops( const FOOTPRINT* aFootprint, PCB_LAYER_ID aLayer );

bool EdgeOutlineRing( const BOARD* aBoard, std::vector<std::array<double, 2>>& aRing );

/// A drawing as the web's edgeShapes / courtyards take it: one open or closed polyline (circles as aCircleN points,
/// arcs as kicad-canvas arcFrom3 + pcb-tools arcPoints, curves as 16 steps).  Appends to aChains.
void WebShapeChain( const PCB_SHAPE* aShape, int aCircleN, std::vector<std::vector<std::array<double, 2>>>& aChains );

/// pcb-tools arcPoints( K.arcFrom3( a, m, b ), a, b ), or [a, b] when the three points make no arc.
std::vector<std::array<double, 2>> WebArcPoints( const std::array<double, 2>& a, const std::array<double, 2>& m,
                                                 const std::array<double, 2>& b );

/// pcb-tools chainLoops( chains, tol ).loops.
std::vector<std::vector<std::array<double, 2>>> WebChainLoops( const std::vector<std::vector<std::array<double, 2>>>& aChains,
                                                               double aTol );

nlohmann::json AutoplaceJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
