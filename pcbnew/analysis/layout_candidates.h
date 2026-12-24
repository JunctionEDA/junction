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
 * @file layout_candidates.h
 * Tools > Layout Candidates... (kind "layout_candidates"): Auto Place run several ways (a seed that changes the order
 * the blocks go down in, and the spacing), each result scored the way a person would judge a placement before
 * routing it, and drawn small so they can be put side by side:
 *
 *   ratsnest     the length left to route (a spanning tree per signal net; ground and rails do not count)
 *   crossings    how many of those connections cross one another (each crossing is a via or a detour later)
 *   congestion   the routing demand of the connections spread over the board (RUDY) against what the copper layers
 *                can carry at the default track and clearance: the worst cell, and the share of the board over 100 %
 *   clashes      overlapping parts and parts off the board
 *   area         the box the parts take
 *
 * The cost is a weighted sum (lower is better); the score is 100 for the best candidate and less for the others in
 * proportion.  The board as it stands is scored the same way, as the row to beat.  Pure: reads the board, returns
 * positions; the host applies one, or saves each as a branch.
 */

#ifndef LAYOUT_CANDIDATES_H
#define LAYOUT_CANDIDATES_H

#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "autoplace.h"

class BOARD;

namespace ANALYSIS
{

struct CANDIDATE_WEIGHTS
{
    double ratsnest = 1, crossings = 1, congestion = 1, area = 1;
};

struct LAYOUT_CANDIDATE_OPTIONS
{
    PLACE_OPTIONS     place;
    int               count = 4;      ///< 2 to 12
    int               seed = 1;       ///< the first seed; candidate i uses seed + i (the first candidate is unseeded)
    CANDIDATE_WEIGHTS weights;
    bool              preview = true; ///< the small drawing of each candidate
};

struct CANDIDATE_METRICS
{
    double ratsnest = 0, area = 0, fill = 0;
    int    clashes = 0, outside = 0, crossings = 0, connections = 0;
    double peak = 0;       ///< the busiest cell: demand / capacity
    double overflow = 0;   ///< percent of the cells over capacity
    double longest = 0;    ///< the longest single connection, mm
};

struct LAYOUT_CANDIDATE
{
    int               rank = 0;
    std::string       name;     ///< "A", "B", ...: fixed by the order they were made in, so a name means one placement
    std::string       choice;   ///< "seed 3, spacing 0.8 mm"
    int               seed = 0;
    double            spacing = 0;
    PLACE_RESULT      result;
    CANDIDATE_METRICS metrics;
    double            cost = 0, score = 0;
    nlohmann::json    preview;
};

struct LAYOUT_CANDIDATES
{
    std::vector<LAYOUT_CANDIDATE> list;      ///< best first
    CANDIDATE_METRICS             current;   ///< the board as it stands
    double                        currentCost = 0, currentScore = 0;
    nlohmann::json                currentPreview;
    std::vector<std::array<double, 2>> outline;
    bool                          cancelled = false;
};

/// The metrics of the board with these placements applied (none: as it stands).  aPreview: also the drawing.
CANDIDATE_METRICS ScorePlacement( const BOARD* aBoard, const std::vector<PLACEMENT>& aPlacements, const BOX4* aOutline,
                                  nlohmann::json* aPreview = nullptr );

double CandidateCost( const CANDIDATE_METRICS& aMetrics, const CANDIDATE_WEIGHTS& aWeights );

LAYOUT_CANDIDATES LayoutCandidates( const BOARD* aBoard, const LAYOUT_CANDIDATE_OPTIONS& aOptions );

nlohmann::json CandidateMetricsJson( const CANDIDATE_METRICS& aMetrics );

/// { "kind": "layout_candidates", "count"?: 4, "seed"?: 1, "weights"?: {ratsnest, crossings, congestion, area},
///   "preview"?: true, and Auto Place's own: "footprints"?, "outline"?, "spacing"?, "grid"?, "fit"?, "maxFill"? }
nlohmann::json LayoutCandidatesJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
