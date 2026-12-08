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

#ifndef AR_GLOBALPLAN_H
#define AR_GLOBALPLAN_H

// router/globalplan.ts: the coarse plan on a tile graph that orders and steers the detailed router.

#include "ar_grid.h"

namespace ANALYSIS
{
namespace AR
{

struct PlanEnd
{
    Pt                 p{};
    std::vector<int>   layers;
    std::optional<Box> box;
};

struct PlanConn
{
    int         id = 0;
    std::string net;
    PlanEnd     a, b;
    double      demand = 0;
};

struct PlanFixed
{
    PlanConn         conn;
    std::vector<int> path;
};

struct PlanGiven
{
    PlanConn                           conn;
    std::vector<std::array<double, 3>> pts;
    std::optional<double>              ring;
};

struct PlanInput
{
    const Grid*             G = nullptr;
    const std::vector<U16>* maps = nullptr;    ///< the reference class's occupancy maps (what was on the board before the run)
    const std::vector<U16>* vmaps = nullptr;
    double                  pitch = 0, viaPitch = 0;   ///< reference track width + clearance; via diameter + clearance (mm)
    std::optional<double>   need;              ///< how far a reference track's centre keeps from a pad (mm)
    std::vector<double>     pref;              ///< per layer: +1 runs horizontally, -1 vertically
    double                  viaMm = 0;         ///< what a via costs, in mm of track
    std::optional<double>   minPitch;          ///< the finest pad pitch on the board (mm): sets the tile size
    std::optional<double>   tile, iters, maxMs;
    /// The repair ladder's feedback: capacity booked away on tile borders where a connection failed, as
    /// [layer, tx, ty, side (0: the tile's east border, 1: its north one), mm].
    std::vector<std::array<double, 5>> book;
    /// Coarse paths of connections that are not planned again: they hold their capacity and are never moved.
    std::vector<PlanFixed> fixed;
    /// Paths someone wrote, per connection: the points it runs through in order, as [x, y, layer].
    std::vector<PlanGiven> given;
};

/// A connection's corridor: per tile 1 when the detailed route may run there, and the layer the plan put it on (-1: any).
struct Corridor
{
    U8                  tiles;
    std::vector<int8_t> layer;
    int                 vias = 0;
    double              overflow = 0;
    std::vector<int>    path;
    bool                moved = false;
    int                 contest = 0;
    bool                given = false;
};

/// An overflowing tile border (side 0: east, 1: north) or via column (side -1) after the negotiation.
struct Hot
{
    int                      l = 0, tx = 0, ty = 0, side = 0;
    double                   over = 0;
    std::vector<std::string> nets;
};

struct PlanResult
{
    int                  k = 0;
    double               T = 0;
    int                  nx = 0, ny = 0;
    JsMap<int, Corridor> corridors;
    int                  iterations = 0;
    double               overflowFirst = 0, overflow = 0;
    int                  crossings = 0, relayered = 0, moved = 0, contested = 0;
    double               ms = 0;
    std::vector<Hot>     hot;   ///< what still overflows, worst first
};

/// The tile size (mm) for a board: three pad pitches, more on a big board (so the graph stays small).
double tileFor( double minPitch, double w, double h, int layers );

PlanResult globalPlan( const PlanInput& inp, const std::vector<PlanConn>& conns );

} // namespace AR
} // namespace ANALYSIS

#endif
