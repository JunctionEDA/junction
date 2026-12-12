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

// Autorouter: the routing grid (router/grid.ts), the scoring weights (weights.ts) and the path search (probe.ts).
//
// The board is sampled on a fine uniform grid.  For every rule class (track width + clearance + via size) there is
// one occupancy map per copper layer: a cell counts the obstacles that a track of that class centred on the cell
// would violate.  A cell with count 0 is a legal track centre.  Counts (not bits) let a net lift its own copper out
// of the map while it is being routed and put it back afterwards.

#ifndef AR_GRID_H
#define AR_GRID_H

#include <functional>
#include <memory>
#include <optional>

#include "ar_js.h"

namespace ANALYSIS
{
namespace AR
{

using Pt = std::array<double, 2>;
using Box = std::array<double, 4>;

/// PcbTools' copper shapes: circle | seg | path | rect | poly.
struct Shape
{
    enum T { NONE, CIRCLE, SEG, PATH, RECT, POLY };

    T               t = NONE;
    double          x = 0, y = 0, r = 0;      ///< circle; r also a seg's and a path's half width
    Pt              a{}, b{};                 ///< seg
    std::vector<Pt> pts;                      ///< path, poly
    double          w = 0, h = 0, rot = 0, rr = 0;   ///< rect
    bool            solid = false;            ///< a polygon that is a pad, not a fill

    static Shape Circle( double x, double y, double r )
    {
        Shape s;
        s.t = CIRCLE; s.x = x; s.y = y; s.r = r;
        return s;
    }

    static Shape Seg( const Pt& a, const Pt& b, double r )
    {
        Shape s;
        s.t = SEG; s.a = a; s.b = b; s.r = r;
        return s;
    }

    static Shape Path( std::vector<Pt> pts, double r )
    {
        Shape s;
        s.t = PATH; s.pts = std::move( pts ); s.r = r;
        return s;
    }

    static Shape Poly( std::vector<Pt> pts, bool solid = false )
    {
        Shape s;
        s.t = POLY; s.pts = std::move( pts ); s.solid = solid;
        return s;
    }
};

using ShapeP = std::shared_ptr<const Shape>;

inline ShapeP mk( Shape s ) { return std::make_shared<const Shape>( std::move( s ) ); }

struct Obstacle
{
    std::string       net;
    std::vector<int>  layers;
    ShapeP            shape;
    double            clr = 0;
    bool              edge = false;
    std::optional<Pt> thru;
    bool              pad = false;
    std::optional<double> drill;   ///< an escape via's own hole (a small via's may differ from its class's)
    bool              stub = false;   ///< the piece from a pad to the grid
    bool              tuned = false;  ///< part of a length-tuning pattern
};

using ObstacleP = std::shared_ptr<Obstacle>;
using U16 = std::vector<uint16_t>;
using U8 = std::vector<uint8_t>;

struct RuleClass
{
    std::string key;
    double      width = 0, clr = 0, viaD = 0, viaDrill = 0;
    std::string kind;            ///< "" = none
    bool        open = true;     ///< may run under a crystal (the crystal's own nets); false keeps it out of G.quiet
    bool        feed = false;    ///< an antenna's own net: may enter G.clear
    std::vector<U16> full;       ///< everything, including what this run has routed
    std::vector<U16> fixed;      ///< only what was on the board before the run (rip-up looks through this one)
    std::vector<U16> vfull, vfixed;   ///< the same two for a via centred on the cell (a wider disc)
};

using RuleClassP = std::shared_ptr<RuleClass>;

/// weights.ts
struct Weights
{
    double length = 1;        ///< per mm of track
    double via = 6;           ///< per via
    double bend45 = 0.6;      ///< per 45 degree corner
    double bend90 = 2.5;      ///< per 90 degree corner
    double wrongDir = 0.3;    ///< per mm run against the layer's prevailing direction
    double viaLevel = 2;      ///< how many corners a via counts for while the search widens
    double extraLevels = 2;   ///< how many more corners than the simplest route the search still considers
    double mitre = 1.2;       ///< longest chamfer cut into a forced 90 degree corner, mm
};

/// The fitted weights (weights.ts TRAINED, written by scripts/router-train.mjs).
Weights TrainedWeights();

/// What the weights were fitted on (weights.ts PROVENANCE): the number of reference boards and of hand-routed
/// connections on them.
// <provenance> (written by server/scripts/router-train.mjs --write)
constexpr int PROVENANCE_BOARDS = 7, PROVENANCE_CONNECTIONS = 641;
// </provenance>

struct Grid
{
    std::vector<double> layerCost;   ///< per layer, what a mm of track counts there; empty = 1 everywhere
    double g = 0, ox = 0, oy = 0;
    int    W = 0, H = 0;
    std::vector<std::string> layers;
    std::vector<uint8_t>     routable;
    U16 noVia;                 ///< SMD pads and via keep-outs: no via may be centred here
    U8  thru;                  ///< the net being routed has a plated hole here: changing layer is free
    U8  outside;               ///< cells outside the board outline; empty = none
    std::vector<U8> keep;      ///< rule areas that keep tracks out, per layer; an empty one = none
    U8  quiet;                 ///< under a crystal: only the crystal's own nets may run there; empty = none
    U8  clear;                 ///< an antenna's clear area: only its feed may run there; empty = none
    U8  noPour;                ///< rule areas where no copper may be poured; empty = none
    double edgeClr = 0, margin = 0;
    double holeClr = 0;        ///< copper of another net keeps this far from a drilled hole; 0 = not set
    JsMap<std::string, std::vector<ObstacleP>> obstacles;   ///< board copper by net ("" = no net, holes, edges)
    JsMap<std::string, RuleClassP>             classes;
    Weights weights;
    /// Signal domains: the extra gap a track of one kind keeps from another net's tracks and vias (not its pads).
    /// G.kinds.get(net): the net's kind, "" for none (a supply, or no kinds on this board); unset = no kinds.
    std::function<std::string( const std::string& )> kinds;
    std::function<double( const std::string&, const std::string& )> sep;
    U8  nearPad;               ///< cells within reach of a pad; empty = none
};

extern const int DX[8], DY[8];

/// Distance from a point to a shape's copper (0 inside).
double pointGap( const Shape& s, double px, double py );
double distSeg( double px, double py, double x1, double y1, double x2, double y2 );
bool   pointInPoly( const std::vector<Pt>& pts, double x, double y );
Box    bboxOf( const Shape& s );

/// Add (sign = 1) or take away (sign = -1) a shape grown by `grow` in an occupancy map.
void stamp( const Grid& G, U16& map, const Shape& s, double grow, int sign );
void stamp( const Grid& G, U16& map, const Shape& s, double grow, int sign, double far_, const U8* near_ );

/// Scan-fill a polygon: calls span(ix0, ix1, iy) for the runs of cell centres inside it.
void fillPoly( const Grid& G, const std::vector<Pt>& pts, const std::function<void( int, int, int )>& span );

struct GridPick
{
    double g = 0, ox = 0, oy = 0;
};

/// The grid pitch and origin: among KiCad's usual grids the one most pad centres sit on, finer first, within a cell
/// budget.  A pad is (x, y) or (x, y, wx, wy) with a weight per axis.
GridPick pickGrid( const std::vector<std::vector<double>>& pads, const Box& bounds, int nLayers, double forced = 0 );

double growFor( const Grid& G, const RuleClass& c, const Obstacle& o );
double growVia( const Grid& G, const RuleClass& c, const Obstacle& o );
/// The extra a track of another signal domain adds to the gap (0 when the two are of a kind, or it is a pad).
double domainGap( const Grid& G, const RuleClass& c, const Obstacle& o );

/// Put an obstacle into (or take it out of) a class's maps: the run's maps, and the board's own too when `fixed`.
void stampClass( const Grid& G, RuleClass& c, const Obstacle& o, int sign, bool fixed );

/// Build the occupancy maps of a rule class from the board's obstacles.
RuleClassP buildClass( Grid& G, const std::string& key, double width, double clr, double viaD, double viaDrill,
                       const std::string& kind = std::string(), bool open = true, bool feed = false );

/// May a via of the class be centred on the cell?  Every copper layer must take it (through vias only).
bool viaFits( const Grid& G, const std::vector<U16>& vmaps, int gi );

// ---------------------------------------------------------------- probe.ts

struct Node
{
    int ix = 0, iy = 0, l = 0;
};

struct Features
{
    double length = 0, vias = 0, b45 = 0, b90 = 0, wrong = 0;
    double plane = 0;
    bool   hasPlane = false;
};

struct Terminal
{
    int              ix = 0, iy = 0;
    std::vector<int> layers;
    std::optional<Pt> esc;
};

struct Win
{
    int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
};

struct ProbeInput
{
    const Grid*             G = nullptr;
    const std::vector<U16>* maps = nullptr;
    const std::vector<U16>* vmaps = nullptr;
    Terminal                src;
    std::optional<Terminal> tgt;
    std::vector<Node>       term;      ///< cells of the target's copper the route may end on
    Win                     win;
    std::vector<double>     pref;      ///< per layer: +1 runs horizontally, -1 vertically, 0 no habit
    Weights                 W;
    bool                    allowVias = true;
    double                  maxSteps = 0;
    std::vector<Features>*  collect = nullptr;          ///< the trainer's hook
    const std::vector<uint8_t>* routable = nullptr;     ///< this connection's own layer set
    double                  maxVias = INF;              ///< candidates with more vias than this are not considered
    std::function<double( const std::vector<Node>& )> extra;   ///< a plan's own cost on top of the trained one
    const U8*               block = nullptr;            ///< per grid cell, 1 where this search may not go on any layer
};

/// Search steps taken by every probe so far: the router's measure of work done, the same on any machine.
struct Work
{
    double steps = 0;
};

extern thread_local Work work;

struct ProbeResult
{
    std::vector<Node> nodes;
    Features          feat;
    double            cost = 0;
    int               corners = 0;
    bool              onTerm = false;
    double            steps = 0;
};

double   costOf( const Features& f, const Weights& W );
/// Length, vias, corners and against-the-grain length of a route given as grid nodes.
Features featuresOf( const Grid& G, const std::vector<Node>& nodes, const std::vector<double>& pref );
int      dirOf( int dx, int dy );

/// The line-probe search (Mikami and Tabuchi, on eight directions and several layers).
std::optional<ProbeResult> probe( const ProbeInput& inp );

} // namespace AR
} // namespace ANALYSIS

#endif
