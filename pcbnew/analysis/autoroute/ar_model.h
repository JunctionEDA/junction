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

// The board as the web editor's router reads it (the document's items in file order, pcb-tools' padsOf, padShape,
// conductors, clusterRoots, netlist, designSettings, netclassOf, edgeShapes, boardOutline and courtyards, and
// canvas/keepout-layer.ts), read off a BOARD.  The router (ar_router) only sees this, never the BOARD.

#ifndef AR_MODEL_H
#define AR_MODEL_H

#include "../si_topology.h"
#include "ar_grid.h"

class BOARD;
class PCB_TRACK;

namespace ANALYSIS
{
namespace AR
{

struct MItem;

/// route-geom.ts padsOf: a pad with its absolute centre.
struct MPad
{
    double      x = 0, y = 0, rot = 0, w = 1, h = 1;
    std::string net;                    ///< nl.table.key(p.net), "" when none
    std::string number, type, shape;    ///< type: smd, thru_hole, np_thru_hole, connect
    std::vector<std::string> layers;    ///< as the file lists them ("*.Cu", "F&B.Cu", "F.Cu", ...)
    int         index = 0;
    ShapeP      copper;                 ///< distances.ts padShape
    std::vector<double> drill;          ///< the numbers of (drill ...): none, one (round) or two (a slot)
    // route.ts padThermal: how the pad meets a pour of its net
    int    zoneConnect = -1;                ///< ZONE_CONNECTION of the pad, else its footprint's; -1 = the zone's
    double thermalAngle = 90;               ///< spoke angle in degrees
    double thermalGap = -1;                 ///< the pad's own thermal gap, -1 = the zone's
    double thermalSpokeWidth = -1;          ///< the pad's own spoke width, -1 = the zone's
    bool   circle = false;                  ///< round, or a custom pad with a round anchor
};

/// A zone or rule area as the router reads its node.
struct MZone
{
    std::string              net;
    std::vector<std::string> layers;        ///< (layer X) or (layers ...), as written
    std::vector<std::vector<Pt>> polygons;  ///< every (polygon ...) outline, holes as further polygons
    bool   keepout = false;
    bool   teardrop = false;                ///< ZONE::IsTeardropArea: part of the tracks it widens, laid again by KiCad
    bool   noTracks = false, noVias = false, noPour = false;
    bool   hasConnectClearance = false;
    double connectClearance = 0;            ///< (connect_pads (clearance c))
    bool   hasMinThickness = false;
    double minThickness = 0.25;
    double thermalGap = 0.5;                ///< (fill (thermal_gap g))
    double thermalSpokeWidth = 0.5;         ///< (fill (thermal_bridge_width w))
    int    padConnection = 1;               ///< ZONE_CONNECTION: 0 none, 1 thermal, 2 solid, 3 thermal for THT only
};

struct MItem
{
    enum KIND { OTHER, FOOTPRINT, SEGMENT, ARC, VIA, ZONE };

    KIND              kind = OTHER;
    std::string       id;
    std::string       ref, lib, value;      ///< a footprint's reference, library id and value
    std::vector<MPad> pads;
    /// drc.ts courtyards(): every loop of the front and back courtyards (only their points are used)
    std::vector<std::vector<Pt>> courtyard;
    MZone             zone;
};

/// netlist.ts Conductor.
struct MCond
{
    enum KIND { PAD, SEGMENT, ARC, VIA, ZONE };

    KIND                     kind = PAD;
    std::string              net;
    std::vector<std::string> layers;     ///< copper layer names, in the set's insertion order
    ShapeP                   shape;
    std::vector<Pt>          anchors;
    Box                      bbox{};
    const MPad*              pad = nullptr;
    const MItem*             item = nullptr;
    double                   size = 0, drill = 0;   ///< a via's
    double                   width = 0;             ///< a track's
};

struct MCluster
{
    std::vector<const MCond*> items;
};

struct MNet
{
    std::string                  key, name;
    int                          code = 0;
    std::vector<const MCluster*> clusters;
};

struct MNetlist
{
    std::vector<MCond>                     conductors;
    std::vector<std::unique_ptr<MCluster>> clusters;
    JsMap<std::string, MNet>               nets;
};

/// drc.ts netclassOf: the effective class's values (the Default class's where it sets none).
struct MNetclass
{
    std::string name;
    bool        hasClearance = false, hasTrack = false, hasViaD = false, hasViaDrill = false, hasDpWidth = false, hasDpGap = false;
    double      clearance = 0, track_width = 0, via_diameter = 0, via_drill = 0, diff_pair_width = 0, diff_pair_gap = 0;
    bool        isDefault = false;      ///< the Default class itself (nc === s.netclasses.Default)
};

/// drc.ts DesignSettings, the fields the router reads.
struct MSettings
{
    double clearance = 0.2, trackWidth = 0.2, viaDiameter = 0.6, viaDrill = 0.3;
    double edgeClearance = 0;
    bool   hasHoleClearance = false;
    double holeClearance = 0;
    double minClearance = 0, minTrackWidth = 0, minViaDiameter = 0, minThroughDrill = 0, minViaAnnular = 0;
    int    minResolvedSpokes = 2;           ///< rules.min_resolved_spokes
    double minHoleToHole = 0.25;            ///< rules.min_hole_to_hole
    bool   holeToHoleIsError = true;        ///< (s.severities.hole_to_hole || "error") === "error"
    std::vector<MNetclass> netclasses;          ///< Object.values(s.netclasses), Default first
    bool                   hasDefault = true;   ///< s.netclasses.Default exists

    std::function<MNetclass( const std::string& )> netclassOf;

    double netClearance( const std::string& aNet ) const
    {
        const MNetclass nc = netclassOf( aNet );
        return nc.hasClearance ? nc.clearance : clearance;
    }
};

struct MKeepoutShape
{
    std::vector<Pt>          pts;
    std::vector<std::string> layers;
};

/// route.ts copperTexts: a visible text on a copper layer, by its box (copper with no net the router keeps clear of).
struct MText
{
    std::string layer;   ///< canonical copper layer name
    Box         box{};   ///< x0, y0, x1, y1 in mm, rounded outward to whole micrometres
};

/// route.ts copperShapes: a graphic shape on a copper layer, as the solid polygons of its copper.
struct MCopperShape
{
    std::string                  layer;   ///< canonical copper layer name
    std::string                  net;     ///< "" when none
    std::vector<std::vector<Pt>> polys;   ///< to the nanometre
};

struct MDoc
{
    std::vector<MItem>       items;
    std::vector<std::string> copper;                  ///< the board's copper layer names, top first
    JsMap<std::string, std::string> layerType;        ///< copper layer name -> signal | power | mixed | jumper
    bool                     hasOutline = false;
    std::vector<Pt>          outline;                 ///< drc.ts boardOutline(doc).outline
    std::vector<ShapeP>      edgeShapes;              ///< drc.ts edgeShapes(doc).shapes
    std::vector<MKeepoutShape> keepoutShapes;         ///< canvas/keepout-layer.ts keepoutShapes
    std::vector<MText>       copperText;              ///< route.ts copperTexts(K, doc, copper), sorted
    std::vector<MCopperShape> copperShapes;           ///< route.ts copperShapes(K, doc, copper), sorted
    STACKUP                  stackup;                 ///< impedance.ts stackupOf(K, doc)
    MSettings                settings;
    MNetlist                 netlist;                 ///< netlist.ts netlist(doc)
};

/// Read the board (call on the thread that owns it).
/// aExtra: tracks and vias that are not on the board yet but count as if they were (on the board's nets).
std::unique_ptr<MDoc> ReadModel( const BOARD* aBoard, const std::vector<const PCB_TRACK*>& aExtra = {} );

/// netlist.ts netlist: find the clusters and each net's clusters again from the conductors (after some were added).
void Recluster( MDoc& aDoc );
/// Which item (and pad of it) each conductor stands for, by index; and the pointers set again from such indexes (after
/// the items were copied or grew).
std::vector<std::pair<long, long>> ConductorIndex( const MDoc& aDoc );
void Repoint( MDoc& aDoc, const std::vector<std::pair<long, long>>& aIndex );
/// A deep copy of a model, to add copper to before a run (ar_pours.cpp).
std::unique_ptr<MDoc> CloneModel( const MDoc& aDoc );

/// netlist.ts clusterRoots: which island of touching copper each conductor is in (the index of its root).
std::vector<int> ClusterRoots( const std::vector<MCond>& aConds );

/// distances.ts shapeGap: the gap between two copper shapes (0 when they touch or overlap).
double shapeGap( const Shape& a, const Shape& b );
/// distances.ts shapesTouch.
bool   shapesTouch( const Shape& a, const Shape& b, double slop );
/// distances.ts shapeBBox.
Box    shapeBBox( const Shape& s );

/// The copper of a round or slotted hole or pad: distances.ts padShape for the shapes "circle" and "oval".
ShapeP roundPadShape( double x, double y, double w, double h, double rot );

} // namespace AR
} // namespace ANALYSIS

#endif
