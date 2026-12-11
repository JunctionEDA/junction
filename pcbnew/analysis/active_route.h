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
 * @file active_route.h
 * Route > ActiveRoute: the person picks unrouted connections (the ratsnest lines themselves, or the pads, tracks and
 * footprints they hang on) and they are routed at once, on the layers allowed, without vias unless asked for.
 *
 *   1. the connections are the board's own ratsnest (RN_NET), narrowed to what was picked;
 *   2. connections that leave from one place and arrive at another together are gathered into groups, so a bus
 *      stays a bus: each group is laid as one bundle of parallel lanes by the sketch planner (sketch_route.cpp),
 *      along a straight line from its pads to its pads, or along the guide the person drew;
 *   3. each group is tried on the allowed layers its pads are on and kept where most of it routes; what a layer
 *      could not take is tried again on the next;
 *   4. every group sees the tracks of the groups before it as copper.
 *
 * Pure: reads the board and answers with the tracks to add; the caller commits them.
 */

#ifndef ACTIVE_ROUTE_H
#define ACTIVE_ROUTE_H

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

/// { "kind": "active_route",
///   what to route, any of (together they narrow the board's open connections; none of them: every connection):
///     "nets": [...], "refs": [...], "pads": [["U1", "3"], ...], "at": [[x, y], ...] (ends at these points),
///     "cross": [[x, y], [x, y]] (ratsnest lines this stroke crosses), "connections": [{ "net", "from", "to" }],
///   "layers"?: ["F.Cu", ...] (the first is preferred), "guide"?: [[x, y], ...], "gap"?: mm, "width"?: mm,
///   "vias"?: false, "time_ms"?: 30000, "info"?: true }
///   -> info: { "connections": [{ "net", "from", "to", "from_ref", "from_pad", "to_ref", "to_pad", "length",
///                                "from_layers", "to_layers" }], "layers": [...] }
///   -> { "items": [ segment / via as the autorouter's ], "total", "routed", "failed": [{ "net", "from", "to", "reason" }],
///        "groups": [{ "layer", "nets", "width", "gap", "centre", "total", "routed" }], "segments", "vias", "notes" }
nlohmann::json ActiveRouteJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif // ACTIVE_ROUTE_H
