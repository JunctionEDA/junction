/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 3
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * @file hand_route.h
 * Hand routing by the numbers: the helpers a person (or an assistant working through the MCP tools) uses to route a
 * bus between two grid arrays the way a layout engineer does it, deciding the order, the layers and the lanes
 * themselves.  Nothing here searches for a route or guesses one: each call either measures the board or lays exactly
 * what was asked and says, in one answer, everything that is in its way.
 *
 *   bga_streets    the channels between a grid array's via rows on every layer: where they run, how many tracks of a
 *                  width fit, which are taken, and which of them a supply ball's pour needs to stay open
 *   planar_order   the nets that run between two parts in the order they leave each of them, the swaps (within the
 *                  groups given, or the parts' Swap Groups) that put both ends in one order, and a layer for each
 *                  net so that no two on a layer cross
 *   lanes          an ordered bundle of parallel tracks on one layer along a centre line, each net from its own via
 *                  or pad to its own via or pad through its lane; every clash with the board and the rules is listed
 *   pour_islands   after a fill: the pads and vias of poured nets the copper did not reach, with the shortest link
 *                  that would join each
 *
 * All four read the board and answer; lanes answers with the items to add (the autorouter's item form), which the
 * caller commits.
 */

#ifndef HAND_ROUTE_H
#define HAND_ROUTE_H

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

/// { "kind": "bga_streets", "ref": "U2", "width"?: mm, "clearance"?: mm, "layers"?: [...], "pours"?: true }
///   -> { "ref", "grid": { pitch_x, pitch_y, cols, rows }, "box": [x0, y0, x1, y1],
///        "streets": [{ "id", "along": "x" | "y" (of the part), "from": [x, y], "to": [x, y], "between": "balls" | "vias",
///                      "layers": { "In2.Cu": { "gap_mm", "tracks", "used": [nets], "free", "reserved"?: ["net pad", ...] } } }],
///        "supplies": [{ "pad", "net", "at": [x, y], "via": bool, "layers": { "In1.Cu": "fed" | "island" } }], "notes" }
nlohmann::json BgaStreetsJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// { "kind": "planar_order", "a": "U1", "b": "U2", "nets"?: [...], "layers"?: [...], "swap"?: { "U1": [[net, ...], ...] },
///   "together"?: [[net, ...], ...], "fixed"?: { net: layer }, "max_per_layer"?: n }
/// (the halves of a differential pair share a layer; a layer takes no more nets than a grid array's streets let out)
///   -> { "axis", "nets": [{ "net", "a": { pad, at, via, across }, "b": {...}, "layer" }], "crossings_before",
///        "crossings_after", "swaps": [{ part, net, from, to }], "assign": { part: { pad: net } },
///        "layers": [{ "layer", "nets": [in lane order] }], "unplaced": [{ net, crosses }], "notes" }
nlohmann::json PlanarOrderJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// { "kind": "lanes", "nets": [in lane order], "layer", "through": [[x, y], ...], "pitch"?: mm, "offsets"?: [mm, ...],
///   "width"?: mm, "ends"?: { net: { "from": [x, y], "to": [x, y] } }, "waypoints"?: { net: { "start": [[x, y]], "end": [[x, y]] } },
///   "join"?: "auto" | "early" | "late", "force"?: false, "escape"?: "auto" | "none", "reach"?: mm, "couple_pairs"?: true }
/// (an end inside a grid array leaves it on a street: in lane order the first free line between the via rows)
///   -> { "fits", "items": [segments], "lanes": [{ net, lane, offset, from, to, length_mm, points }],
///        "clashes": [{ net, segment, with: { kind, net, ref, at }, gap_mm, need_mm }], "room_mm", "notes" }
nlohmann::json LanesJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// { "kind": "pour_islands", "nets"?: [...], "width"?: mm }
///   -> { "filled", "nets": [{ net, islands: [{ pads, vias, tracks, links: [{ layer, from, to, length_mm, fits, blocked_by }] }] }],
///        "islands", "notes" }
nlohmann::json PourIslandsJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// { "kind": "tune_flight", "nets": [...], "match"?: net | [p, n], "target_ps"?: number, "tolerance_ps"?: 2, "area"?: [x0, y0, x1, y1],
///   "stretches"?: { net: { "at": [x, y], "to": [x, y], "layer"? } }, "from"?: ref, "to"?: ref, "measure"?: "flight" | "route",
///   "side"?: "auto" | "left" | "right", "amplitude"?: mm, "spacing"?: mm, "replace"?: true, "passes"?: 6,
///   "pair_tolerance_ps"?: 1 }
///   -> { "ok", "target_ps", "measured", "nets": [{ net, before_ps, after_ps, error_ps, added_mm, ok, note, pair_with?,
///        pair_skew_ps?, skew_bump_mm? }], "advice"?, "longest_ps"?, "changes": wire changes }
/// (hand_tune.cpp) Each net gets one tuning pattern on its stretch; what is matched is the measured delay, pass by pass.
nlohmann::json TuneFlightJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif // HAND_ROUTE_H
