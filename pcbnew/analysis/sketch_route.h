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
 * @file sketch_route.h
 * Route > Sketch Route, Route > Route Bus and Place > Sketch Placement: the person draws a rough line over the board
 * and the tracks or the parts follow it.
 *
 * Sketch and bus routing (one planner, a single net is a bus of one):
 *   1. each net's open connection whose two ends lie nearest the two ends of the sketch is the one to make;
 *   2. the bundle's centre line is searched along the sketch on a fine grid, in 45 degree steps, as one wide track
 *      (all the lanes and their gaps) that keeps the design rules' clearance from everything else on the layer;
 *   3. the centre line is split into one lane per net, in the order the pads lie across it, a lane's width and
 *      the gaps from the net classes;
 *   4. every pad joins its lane with a straight run and one 45 degree jog, staggered so the jogs keep clearance;
 *   5. what does not fit that way (a pad on another layer, a lane that is blocked, ends that cross over) is handed
 *      to the autorouter with the lanes already laid, the lane as its written path.
 * Nothing is laid that breaks a clearance: every segment is checked against the board before it is kept.
 *
 * Sketch placement: the chosen footprints are spread along an open line (turned to follow it when asked), or packed
 * inside a closed loop.  Courtyards keep the spacing asked for from each other and from the parts that stay.
 *
 * Pure: both read the board and answer with what to add or move; the caller commits it.
 */

#ifndef SKETCH_ROUTE_H
#define SKETCH_ROUTE_H

#include <nlohmann/json.hpp>
#include <vector>

class BOARD;
class PCB_TRACK;

namespace ANALYSIS
{

/// { "kind": "sketch_route", "path": [[x, y], ...], "nets"?: [...], "layer"?: "F.Cu", "mode"?: "auto" | "bus" | "free",
///   "gap"?: mm, "width"?: mm, "reach"?: 3, "vias"?: true, "time_ms"?: 20000, "info"?: true }
///   -> { "items": [ segment / via as the autorouter's ], "total", "routed", "failed": [{ "net", "reason" }],
///        "bus": { "layer", "nets" (across the bundle), "width", "gap", "centre": [[x, y], ...] },
///        "members": [{ "net", "width", "lane", "start", "end" }], "notes": [...] }
/// "info": true answers the nets, their widths and the bundle's width without routing (a tool's preview).
nlohmann::json SketchRouteJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// The same with tracks and vias that are not on the board yet counted as if they were (what an earlier call of one
/// run laid: active_route.cpp routes group after group).  Further keys a caller may give:
///   "ends": { net: [[x, y], [x, y]] }   the connection of a net to make, where the caller knows it;
///   "open_end": true | "auto"           the lanes stop side by side at the end of the path (true), or do so unless
///                                       most nets have their other end there ("auto"): Route Multiple Tracks;
///   "layers": [...]                     the copper layers the autorouter may finish on;
///   "finish": false                     what does not fit as a lane is left open instead of autorouted.
nlohmann::json SketchRouteWith( const BOARD* aBoard, const nlohmann::json& aRequest,
                                const std::vector<const PCB_TRACK*>& aBase );

/// { "kind": "sketch_place", "path": [[x, y], ...], "footprints": [refs], "closed"?: bool, "spacing"?: 0.5,
///   "rotate"?: "keep" | "along" | "across", "angle_step"?: 45, "order"?: "path" | "ref" | "net", "grid"?: mm }
///   -> { "mode": "line" | "area", "placements": [{ "ref", "id", "x", "y", "rot" }], "unplaced": [refs],
///        "unknown": [refs], "notes": [...] }
nlohmann::json SketchPlaceJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif // SKETCH_ROUTE_H
