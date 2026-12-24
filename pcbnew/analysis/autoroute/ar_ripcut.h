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

// router/ripcut.ts.  Rip-up by minimum cut: which routes to take up so that a connection left open gets through.
//
// Ported from Copper's router v2 (src/copper_kicad/pcb/v2/repair.py, the "min-cut rip" rung of its repair ladder;
// MIT licence, github.com/claynicholson/copper-kicad-mcp):
// - every route already laid is a wall with a price: what it costs to take it up and lay it again;
// - the cheapest set of walls between the two ends is the minimum cut.  On a board's plane it is found as its dual,
//   a shortest path (Dijkstra, no A*) on the grid through the board's own fixed copper that pays a wall's price on
//   entering its copper, so the walls the path crosses are exactly the routes to take up;
// - only those come up; the open connection is laid, then they are laid again, and the result is kept only when
//   fewer connections are open than before.
// Ours: the cut is taken on the routing grid of the line search, per layer, with vias as edges between layers.

#ifndef AR_RIPCUT_H
#define AR_RIPCUT_H

#include "ar_grid.h"

namespace ANALYSIS
{
namespace AR
{

/// A route already laid that the cut may cross: its copper, and what crossing it costs (infinity: a wall).
struct CutRoute
{
    int                    id = 0;
    std::vector<ObstacleP> shapes;
    double                 price = 0;
};

struct CutInput
{
    const Grid*             G = nullptr;
    const std::vector<U16>* maps = nullptr;    ///< the board's own copper only (the run's routes are `routes`)
    const std::vector<U16>* vmaps = nullptr;
    std::vector<uint8_t>    routable;
    bool                    allowVias = true;
    double                  viaMm = 0;
    std::vector<Node>       src, dst;
    Win                     win;
    std::vector<CutRoute>   routes;
    /// How far a track centre (or a via centre) of the connection must keep from a piece of copper.
    std::function<double( const Obstacle& )> grow, vgrow;
    double                  maxSteps = 0;
};

struct Cut
{
    std::vector<int> victims;
    double           price = 0, length = 0;
    int              vias = 0;
    double           steps = 0;
};

/// The cheapest set of laid routes whose removal opens a way from `src` to `dst`; nothing when there is no way even
/// through every route that may be taken up.
std::optional<Cut> minCut( const CutInput& inp );

} // namespace AR
} // namespace ANALYSIS

#endif
