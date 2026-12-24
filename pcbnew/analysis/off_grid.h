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
 * @file off_grid.h
 * Inspect > Off-Grid Items... and Edit > Align to Grid (Altium's "Find Off-Grid"), line for line from the web
 * editor's tools/pcb-tools/off-grid.ts.
 *
 * Align to Grid moves each item onto the grid (from the board's grid origin): a footprint, via, text or circle by its
 * anchor (the whole item moves), a straight track or a line, rectangle or polygon by each of its points (so two
 * tracks that meet still meet afterwards).  Arcs move by their start.
 *
 * The finder lists what sits off the grid by more than a tolerance: footprints, vias, track ends and (optionally)
 * board graphics.  A track end on a pad or a via is not counted.  Fix moves the listed items the same way; a track end
 * that is fixed takes every other track end at the same point with it.
 */

#ifndef OFF_GRID_H
#define OFF_GRID_H

#include <functional>
#include <string>
#include <vector>

class BOARD;
class BOARD_ITEM;

namespace ANALYSIS
{

struct GRID_SPEC
{
    double gx = 0, gy = 0;             ///< mm
    bool   hasOrigin = false;          ///< else the board's grid origin
    double ox = 0, oy = 0;
};

struct OFF_GRID_OPTIONS : GRID_SPEC
{
    double tolerance = 0.001;
    bool   footprints = true, vias = true, tracks = true, graphics = false;
};

struct OFF_GRID_ROW
{
    std::string id, kind, name, layer;
    double      x = 0, y = 0, dx = 0, dy = 0;   ///< where it is, and the move that puts it on the grid
};

struct OFF_GRID_REPORT
{
    std::vector<OFF_GRID_ROW> rows;
    int                       checked = 0;
    double                    gx = 0, gy = 0, ox = 0, oy = 0;
};

OFF_GRID_REPORT OffGridReport( const BOARD* aBoard, const OFF_GRID_OPTIONS& aOptions );

/// Called with each item just before it changes (a commit's Modify).
using BEFORE_CHANGE = std::function<void( BOARD_ITEM* )>;

/// Align to Grid on the given items; returns how many moved.
int AlignToGrid( BOARD* aBoard, const std::vector<BOARD_ITEM*>& aItems, const GRID_SPEC& aGrid,
                 const BEFORE_CHANGE& aBefore );

/// Fix what the finder listed; returns how many items changed.
int FixOffGrid( BOARD* aBoard, const std::vector<OFF_GRID_ROW>& aRows, const GRID_SPEC& aGrid,
                const BEFORE_CHANGE& aBefore );

std::string OffGridCsv( const std::vector<OFF_GRID_ROW>& aRows );

} // namespace ANALYSIS

#endif
