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
 * @file body_clearance.h
 * 3D component body clearance (Altium's Component Clearance rule, which checks bodies in 3D, not courtyards) and the
 * rigid-flex board folded at its bends, with the parts that meet once it is folded.  Line for line the web editor's
 * mech/body3d.ts with the bodies it reads (viewer3d/bodies.ts footprintBody, viewer3d/parts.ts partSolids), so the
 * desktop's Inspect > 3D Body Clearance and the web's give the same clashes (analysis kind "body_clearance";
 * tools/wasm-engine/compare/body-compare.cjs compares the two).
 *
 * A body is the part the 3D viewer draws as its stand-in: the modelled solids where parts.ts models the part from its
 * library name, else a prism over the courtyard to a height estimated from its kind and size; a footprint's "Height"
 * field sets the height outright.  Each solid becomes an oriented box.  Pure geometry in board millimetres (Y down,
 * Z up out of the front face).
 */

#ifndef BODY_CLEARANCE_H
#define BODY_CLEARANCE_H

#include <array>
#include <optional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;
class FOOTPRINT;

namespace ANALYSIS
{

using BPT = std::array<double, 2>;
using BV3 = std::array<double, 3>;

/// One solid of a modelled part (parts.ts Solid), footprint-local until FootprintBody maps it to the board.
struct BODY_SOLID
{
    enum KIND { PRISM, CYL, SWEEP } k = PRISM;
    std::vector<BPT> pts;          ///< PRISM: its outline
    double           z0 = 0, z1 = 0;
    BPT              a{}, b{};     ///< CYL / SWEEP: the axis ends
    double           r = 0, z = 0; ///< CYL: radius and axis height
    std::vector<BPT> outer;        ///< SWEEP: the section as [offset, height] pairs
};

/// One pad in footprint-local millimetres (parts.ts LocalPad).
struct BODY_PAD
{
    std::string num;
    double      x = 0, y = 0, w = 0, h = 0;
    bool        drill = false;
};

struct BODY_BOX2
{
    double x0, y0, x1, y1;
};

/// The stand-in body of one footprint (bodies.ts Body, the fields the clearance check reads).
struct BODY
{
    std::string                            id, ref;
    bool                                   back = false;
    std::vector<BPT>                       pts;     ///< the outline the plain prism stands on
    double                                 height = 0;
    std::optional<std::vector<BODY_SOLID>> solids;  ///< board millimetres
    std::string                            inner;   ///< an embedded part: the inner copper it sits on
    std::optional<double>                  face;
};

/// An oriented box: centre, three unit axes, half sizes.
struct BOX3
{
    BV3                c{};
    std::array<BV3, 3> ax{};
    BV3                h{};
};

struct BODY_PART
{
    std::string       id, ref;
    bool              back = false;
    double            height = 0;
    std::string       source;   ///< "field", "model" or "estimate"
    std::vector<BOX3> boxes;
    double            x = 0, y = 0;
};

struct BODY_CLASH
{
    std::string                a, b;
    std::array<std::string, 2> ids;
    double                     gap = 0;
    std::string                kind;   ///< "collision" or "clearance"
    double                     x = 0, y = 0, z = 0;
    std::string                side;   ///< "top", "bottom" or "folded"
    std::string                text;
};

/// A bend area (a rule area named "Bend: R 1 mm, 90°, inner top"; pcb-tools/rigid-flex.ts).
struct BEND_AREA
{
    std::string          id, name;
    std::vector<BPT>     poly;
    double               radius = 1, angle = 90;
    bool                 innerBottom = false;
    bool                 hasLine = false;
    BPT                  lineA{}, lineB{};
};

struct RIGID
{
    std::array<BV3, 3> R{ { { 1, 0, 0 }, { 0, 1, 0 }, { 0, 0, 1 } } };
    BV3                t{ 0, 0, 0 };
    bool               identity = true;
};

struct FOLD_BEND
{
    std::string      id, name;
    std::vector<BPT> poly;
    BPT              s0{}, U{}, V{};
    double           w = 0, R = 0, theta = 0, sigma = 1;
    int              near_ = -1, far_ = -1;
};

struct FOLD_REGION
{
    RIGID                    motion;
    int                      cells = 0;
    std::vector<std::string> via;
};

struct FOLD_MODEL
{
    double                   cell = 1, x0 = 0, y0 = 0;
    int                      nx = 0, ny = 0;
    std::vector<int>         grid;   ///< per cell: -1 outside, region >= 0, or -(2 + bend index)
    std::vector<FOLD_REGION> regions;
    std::vector<FOLD_BEND>   bends;
    int                      anchor = 0;
    double                   thickness = 1.6;
    std::vector<std::string> warnings;
};

/// One shaded face of the folded picture, already projected (x right, y down) with its depth.
struct FOLD_FACE
{
    std::vector<std::array<double, 2>> pts;
    double                             depth = 0;
    unsigned char                      rgb[3]{};
    bool                               part = false;   ///< a part's face (drawn with a dark edge)
};

/// The footprint's stand-in body (bodies.ts footprintBody); none for board features and DNP parts.
std::optional<BODY> FootprintBody( const FOOTPRINT* aFootprint, bool aWithDnp = false );

/// parts.ts partSolids: the modelled solids of a part from its library name and pads (footprint-local).
std::optional<std::vector<BODY_SOLID>> PartSolids( const std::string& aLib, const std::string& aRef,
                                                   const std::vector<BODY_PAD>& aPads,
                                                   const std::optional<BODY_BOX2>& aFab,
                                                   const std::optional<std::array<double, 3>>& aFabCircle,
                                                   bool aSmd );

/// The board's parts as boxes (body3d.ts bodyParts).
std::vector<BODY_PART> BodyParts( const BOARD* aBoard, double aThickness );

/// Separating-axis distance between two oriented boxes: > 0 a lower bound of the gap, < 0 how deep they overlap.
double BoxGap( const BOX3& a, const BOX3& b );

/// Bodies on the same side closer than the clearance in 3D, worst first.
std::vector<BODY_CLASH> BodyClearance( const std::vector<BODY_PART>& aParts, double aClearance = 0.25 );

/// The board's bend areas, in file order.
std::vector<BEND_AREA> BoardBends( const BOARD* aBoard );

/// The folded state: which piece each point of the board is on and how it moves.
FOLD_MODEL FoldModel( const BOARD* aBoard, const std::vector<BEND_AREA>& aBends, double aThickness,
                      double aCellMm = 0 );

/// Where a point of the flat board (z above the front face) goes with the board folded.
BV3 FoldPoint( const FOLD_MODEL& m, double x, double y, double z = 0 );

/// The folded board's collisions: bodies on different pieces, and bodies that run into another piece of the board.
std::vector<BODY_CLASH> FoldedClashes( const FOLD_MODEL& m, const std::vector<BODY_PART>& aParts,
                                       double aClearance = 0.25 );

/// The folded board as shaded faces seen from yaw / pitch (degrees), back to front (body3d.ts foldedSvg).
std::vector<FOLD_FACE> FoldedFaces( const FOLD_MODEL& m, const std::vector<BODY_PART>& aParts, double aYaw,
                                    double aPitch, const std::vector<BODY_CLASH>& aClashes,
                                    const unsigned char aBoardRgb[3] );

/// The board's thickness in mm (Board Setup's).
double BoardThicknessMm( const BOARD* aBoard );

nlohmann::json ClashJson( const BODY_CLASH& c );

/// Analysis kind "body_clearance": { clearance?: 0.25, fold?: true } -> the MCP run_checks body_clearance answer
/// (ai/design.ts bodyChecks): { flat, folded (null on a rigid board), warnings, parts, estimated, bends }.
nlohmann::json BodyClearanceJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
