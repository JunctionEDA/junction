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
 * @file layout_reuse.h
 * Reuse a past layout (Tools > Reuse Past Layout..., MCP layout_reuse): how a chip was placed on another board, with
 * the small parts wired to it (decoupling capacitors, crystal and its load capacitors, pull-ups, series resistors)
 * and the copper between them, applied to the same chip on this board.
 *
 * A board's cluster round a chip (its "template") is the chip and every part of up to eight pads that sits within
 * `radius` of it and shares a net with one of its pins other than ground, with the tracks, arcs and vias of the
 * cluster's nets that lie among them (copper left with a free end once the rest is cut away is dropped).  Applying it
 * matches each part of the template to a part on this board wired to the same pins of the chip (pad for pad, a
 * two-pad part either way round), preferring the same footprint, then the same value, then the one nearest its new
 * place; the chip's own pads give the transform from the old board to this one (turned, and mirrored when one chip
 * sits on the back), and each part's pads are fitted onto where the old board had them.
 *
 * Analysis kind "layout_reuse" on the open board:
 *   { "kind": "layout_reuse", "anchor": "U3",
 *     "sources"?: [ { "id"?, "name"?, "pcb": "<board text>", "refs"?: [ "U1", ... ] } ],  other boards to look in
 *     "self"?: true,          also the other instances of the chip on this board
 *     "template"?: { ... },   apply this template (from an earlier answer) instead of looking
 *     "radius"?: 6,           mm round the chip a part may sit and still belong to its cluster
 *     "routing"?: true,       bring the cluster's tracks and vias along
 *     "max"?: 12 }            candidates answered
 *   -> { "anchor": { ref, footprint, value, side, parts: [refs wired to it here] },
 *        "candidates": [ { source, ref, footprint, value, score, members, matched, tracks, vias, template, plan } ],
 *        "plan"? (with template) }
 * A plan is { moves: [ { ref, x, y, rotation, side, from } ], tracks: [ { start, end, mid?, width, layer, net } ],
 *   vias: [ { at, size, drill, net, layers } ], unmatched: [ { ref, footprint, value, why } ], left: [refs],
 *   overlaps: [ { ref, with } ], conflicts: [ { net, layer, at, with } ], notes: [...] }, in board millimetres.
 */

#ifndef LAYOUT_REUSE_H
#define LAYOUT_REUSE_H

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

nlohmann::json LayoutReuseJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
