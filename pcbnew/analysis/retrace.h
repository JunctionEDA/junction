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
 * @file retrace.h
 * Route > Retrace Selected (Altium's Retrace), the web editor's pcb-tools/retrace.ts line for line: fit routed copper
 * to the rules as they stand now without re-routing it.  Each track keeps its path; its width becomes the rules' (a
 * custom track_width rule, else its net class, a pair member the pair width), and the coupled runs of a differential
 * pair move apart or together, each by half, to the rule's gap (the segments that join a moved run are stretched to its
 * new ends; a run that ends on a pad or via gets a short neck back to it).  A change that would come closer than the
 * clearance to copper of another net is left out and reported.
 */

#ifndef RETRACE_H
#define RETRACE_H

#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

struct RETRACE_OPTIONS
{
    std::vector<std::string> ids;     ///< the tracks to retrace; empty: every track of `nets`, or of the board
    std::vector<std::string> nets;
    bool widths = true, gaps = true;
};

struct RETRACE_ROW
{
    std::string id, net, layer, what;   ///< what: "width" or "gap"
    double      from = 0, to = 0;
};

struct RETRACE_SKIP
{
    std::string id, net, layer, what, reason;
};

/// A track of the plan with its new ends and width (one already on the board), or a new neck (id empty).
struct RETRACE_ITEM
{
    std::string id, net, layer;
    bool        arc = false;
    double      x1 = 0, y1 = 0, x2 = 0, y2 = 0, width = 0;
};

struct RETRACE_PLAN
{
    std::vector<RETRACE_ITEM> changed, added;
    std::vector<RETRACE_ROW>  rows;
    std::vector<RETRACE_SKIP> skipped;
    std::string               label;
    int                       tracks = 0, pairs = 0;
};

RETRACE_PLAN Retrace( BOARD* aBoard, const RETRACE_OPTIONS& aOptions );

nlohmann::json RetracePlanJson( const RETRACE_PLAN& aPlan );

/// { "kind": "retrace", "ids", "nets", "widths", "gaps" } -> the plan
nlohmann::json RetraceJson( BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif // RETRACE_H
