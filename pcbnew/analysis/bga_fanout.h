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
 * @file bga_fanout.h
 * BGA fanout (Altium's Fanout Component, Cadence's Fanout by Pick), the web editor's pcb-tools/bga-fanout.ts line
 * for line: every ball of a grid array gets a dogbone, a short track at 45 degrees to a via in the gap between four
 * balls, pointing away from the package centre.  The outer rings, whose signals can leave on the pad layer, are left
 * to the router (their supply and ground balls still get a via); a via that cannot keep its clearance between the
 * balls goes in the pad when via-in-pad is allowed and is skipped with the reason otherwise.
 *
 * The plan changes nothing: Route > Fanout BGA... previews it and commits its tracks and vias as one step, the web
 * editor runs the same plan through the engine (analysis kind "bga_fanout").
 */

#ifndef BGA_FANOUT_H
#define BGA_FANOUT_H

#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;
class FOOTPRINT;

namespace ANALYSIS
{

struct BGA_GRID
{
    double pitchX = 0, pitchY = 0;
    int    cols = 0, rows = 0, balls = 0;
};

struct BGA_OPTIONS
{
    int    skipRings = 1;
    bool   autoRings = false;    ///< skipRings "auto": as many rings as can leave on the surface
    bool   viaInPad = false;
    double viaSize = 0, viaDrill = 0, width = 0;   ///< mm; 0 = the net class's
    bool   hasNets = false;      ///< only the nets in `nets`
    std::vector<std::string> nets;
    std::string supplies;        ///< a regular expression for the supply nets; empty = the usual names
};

/// A new item of the plan: a track (x1, y1 to x2, y2 on layer) or a through via at (x1, y1).
struct BGA_ITEM
{
    bool        via = false;
    double      x1 = 0, y1 = 0, x2 = 0, y2 = 0;
    double      width = 0;           ///< a track's width, mm
    double      size = 0, drill = 0; ///< a via's, mm
    std::string layer, net;
};

struct BGA_BALL
{
    std::string pad, net;
    int         ring = 0;
    bool        hasVia = false;
    double      vx = 0, vy = 0;
    std::string why;
};

struct BGA_RING
{
    int         ring = 0;
    std::string layer;            ///< empty: no layer left for it
    std::string how;              ///< "surface" or "via"
    int         balls = 0;
    std::vector<std::string> nets;
};

struct BGA_LAYER
{
    std::string layer;
    int         rings = 0;
    bool        usable = false;
    std::string why;
};

struct BGA_PLAN
{
    std::string ref;
    bool        hasGrid = false;
    BGA_GRID    grid;
    std::vector<BGA_ITEM>  items;
    int         vias = 0, inPad = 0, moved = 0;
    std::vector<BGA_BALL>  balls;
    std::vector<std::pair<std::string, std::string>> skipped;   ///< pad number, why
    std::vector<BGA_RING>  rings;
    std::vector<BGA_LAYER> layers;
    std::string note;
};

/// A net's net class sizes in mm (the effective class; the Default class's values where it sets none): drc.ts netclassOf.
struct NET_SIZES
{
    double clearance = 0, track = 0, viaD = 0, viaH = 0, dpWidth = 0, dpGap = 0;
};

/// The net's sizes; "" gives the Default class's.
NET_SIZES NetSizes( const BOARD* aBoard, const std::string& aNet );

/// A number as JavaScript's String(number) writes it (the shortest text that reads back as the same double).
std::string JsNumber( double aValue );

/// The ball grid of a footprint in its own frame; false when its pads do not stand on one.
bool BgaGrid( const FOOTPRINT* aFootprint, BGA_GRID& aGrid );

/// The grid-array footprints of the board, in board order.
std::vector<const FOOTPRINT*> BgaFootprints( const BOARD* aBoard );

/// The dogbone fanout of one grid-array footprint (nothing is changed).
BGA_PLAN BgaFanout( const BOARD* aBoard, const FOOTPRINT* aFootprint, const BGA_OPTIONS& aOptions );

/// The plan with bga-fanout.ts's field names (changes as plain items).
nlohmann::json BgaPlanJson( const BGA_PLAN& aPlan );

/// { "kind": "bga_fanout", "ref": "U1", "skip_rings": 1 | "auto", "via_in_pad", "via_size", "via_drill", "width",
/// "nets" } -> the plan; without "ref": { "footprints": [ { ref, grid } ] }.
nlohmann::json BgaFanoutJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif // BGA_FANOUT_H
