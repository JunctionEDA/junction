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
 * @file enclosure.h
 * Tools > Enclosure from Board: a two-part case (base and lid) fitted to the board in one step.  The walls follow
 * the board outline at a gap, the base has a standoff under every mounting hole, the lid a post over it (one screw
 * through the lid, the board and into the standoff holds the three together), the halves locate on a lip, and the
 * wall is opened in front of every connector (or other part) that sits at the board edge.  Heights come from the
 * parts' 3D bodies (body_clearance.cpp BodyParts): the tallest part on each side sets the room above and below.
 *
 * The plan is the shared core's (analysis kind "enclosure", desktop and wasm alike).  Besides the measured
 * features it carries the solids as a short recipe of extrusions: prisms (a polygon swept between two heights)
 * and cylinders, each added to or cut from a body, in order.  The desktop dialog builds the recipe with
 * OpenCASCADE (enclosure_occ.cpp), the web with the part studio's kernel; neither decides anything itself.
 *
 * Coordinates: x and y are board millimetres (Y down, as in the board file); z is up, 0 at the board's back face
 * and the board's thickness at its front face, the frame KiCad's STEP export uses, so the enclosure's STEP lines up
 * with the board's.
 */

#ifndef ENCLOSURE_H
#define ENCLOSURE_H

#include <array>
#include <set>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

using EPT = std::array<double, 2>;

struct ENCLOSURE_OPTIONS
{
    double wall = 2.0;             ///< wall thickness
    double floor = 2.0;            ///< floor and lid top thickness
    double gap = 0.5;              ///< board edge to the inside of the wall
    double topClearance = 2.0;     ///< above the tallest part on the front
    double bottomClearance = 1.0;  ///< below the tallest part on the back
    double minStandoff = 3.0;      ///< standoffs are never lower than this
    bool   lip = true;             ///< the base's wall stands up into a rebate in the lid
    double lipHeight = 2.0;
    double lipClearance = 0.2;
    std::string screw = "auto";    ///< "auto" (from the hole) or M2, M2.5, M3, M4
    bool   lidScrews = true;       ///< lid posts with through holes: one screw holds lid, board and base
    bool   openings = true;
    double openingClearance = 0.5;
    double edgeReach = 1.0;        ///< a part this close to the edge (or over it) gets an opening
    bool   vents = false;          ///< slots in the lid's top
    double ventWidth = 2.0;
    double ventPitch = 4.0;
    std::set<std::string> skip;    ///< references whose opening is left out
};

struct ENCLOSURE_HOLE
{
    std::string ref;               ///< the footprint, or "" for a hole drawn on Edge.Cuts
    double      x = 0, y = 0, drill = 0;
    std::string screw;             ///< M2, M2.5, M3, M4, M5
    double      standoff = 0;      ///< post diameter
    double      tap = 0, clear = 0, head = 0, headHeight = 0;
    double      post = 0;          ///< the lid's post diameter (0: none)
    double      length = 0;        ///< the longest standard screw that fits (0: none fits)
    double      seat = 0;          ///< where its head sits (z): the counterbore's floor in the lid
};

struct ENCLOSURE_OPENING
{
    std::string ref, side;         ///< side: "left", "right", "top", "bottom" (of the board as drawn) or "edge"
    double      x = 0, y = 0;      ///< the middle of the opening on the board edge
    EPT         along{}, out{};    ///< unit vectors: along the wall, out of the board
    double      width = 0, z0 = 0, z1 = 0;
    bool        overhang = false;  ///< the part reaches over the board edge
    std::vector<std::string> bodies;
};

struct ENCLOSURE_SHAPE
{
    std::string      type;         ///< "prism" or "cylinder"
    std::vector<EPT> pts;          ///< prism: the polygon
    std::vector<std::vector<EPT>> holes;   ///< prism: polygons taken out of it
    double           x = 0, y = 0, r = 0;   ///< cylinder: axis and radius
    double           z0 = 0, z1 = 0;
};

struct ENCLOSURE_OP
{
    bool            add = true;
    std::string     role;          ///< shell, cavity, lip, rebate, standoff, hole, post, counterbore, opening, vent
    std::string     ref;           ///< the hole's or part's reference, where there is one
    ENCLOSURE_SHAPE shape;
};

struct ENCLOSURE_BODY
{
    std::string               name;
    std::vector<ENCLOSURE_OP> ops;
};

struct ENCLOSURE_PLAN
{
    bool                              ok = false;
    std::string                       error;
    ENCLOSURE_OPTIONS                 options;
    double                            thickness = 1.6;
    double                            bottom = 0, floorTop = 0, boardTop = 0, split = 0, ceiling = 0, top = 0;
    double                            tallestTop = 0, tallestBottom = 0;
    std::string                       tallestTopRef, tallestBottomRef;
    double                            minX = 0, minY = 0, maxX = 0, maxY = 0;   ///< outside
    std::vector<std::vector<EPT>>     board, inner, outer;
    std::vector<ENCLOSURE_HOLE>       holes;
    std::vector<ENCLOSURE_OPENING>    openings;
    int                               vents = 0;
    std::string                       screwSize;
    double                            screwLength = 0;
    std::vector<ENCLOSURE_BODY>       bodies;
    std::vector<std::string>          warnings;
};

ENCLOSURE_OPTIONS EnclosureOptions( const nlohmann::json& aOptions );

ENCLOSURE_PLAN PlanEnclosure( const BOARD* aBoard, const ENCLOSURE_OPTIONS& aOptions );

nlohmann::json EnclosurePlanJson( const ENCLOSURE_PLAN& aPlan, bool aWithRecipe = true );

/// { "kind": "enclosure", "options"?: {...}, "recipe"?: true }
nlohmann::json EnclosureJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
