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

// The board autorouter: router/route.ts of the web editor, line for line, on the board model of ar_model.h.  The
// comments that explain why the router does what it does are with the code in the .cpp files, as in route.ts.

#ifndef AR_ROUTER_H
#define AR_ROUTER_H

#include <functional>
#include <map>
#include <memory>
#include <set>
#include <unordered_map>
#include <unordered_set>

#include <nlohmann/json.hpp>

#include "ar_fanout.h"
#include "ar_globalplan.h"
#include "ar_grid.h"
#include "ar_ladder.h"
#include "ar_model.h"
#include "ar_ripcut.h"

namespace ANALYSIS
{
namespace AR
{

/// Hole clearance is kept with this much to spare: a diagonal track on the grid can come a few microns closer to a
/// via's hole than its grown cell says (Cyberboard: 0.2419 mm against a 0.25 mm rule).
constexpr double HOLE_SLACK = 0.012;

using CellBox = std::array<int, 4>;

struct NetPlan
{
    std::vector<std::string> layers;      ///< copper layers the net should run on
    double width = 0;                     ///< track width in mm (never below the board's minimum); 0 = not set
    double impedance = 0;                 ///< ohms; 0 = not set
    std::optional<bool>   allowVias;
    std::optional<double> maxVias;
    std::vector<Box> avoid;               ///< areas this net stays out of
    std::vector<Box> viaAvoid;            ///< areas where this net may run tracks but put no via
    double priority = 0;                  ///< higher routes earlier (after `order`)
    std::string kind;                     ///< what the net carries, when its name does not say; "" = by name
};

struct MatchSpec
{
    std::vector<std::string> nets;
    std::optional<double>    tolerance, length;
};

struct KeepoutSpec
{
    std::vector<std::string> layers;
    Box                      box{};
};

struct PathPt
{
    double      x = 0, y = 0;
    bool        isNum = false;
    double      num = 0;
    std::string name;
};

/// route.ts Plan: false, true or an object.
struct PlanOptions
{
    bool on = false;
    std::optional<double> tile, iters, layerCost, outside, open, ring;
    bool mask = false, vias = false, strict = false;
    std::string steer;                    ///< "moved" (default), "all", "none"
    bool order = true, rip = true;
    /// Paths written by the routing AI (or a person), by net: each a list of points [x, y, layer].
    JsMap<std::string, std::vector<std::vector<PathPt>>> paths;
    bool hasPaths = false;
};

struct ViewOptions
{
    bool        on = false;
    std::string ref;
    std::optional<Box> box;
    std::vector<double> depths;
    std::optional<double> margin;
};

/// The Route Planner (kind "route_plan", ar_router_planner.cpp): a look at the open connections for whoever routes
/// them by hand (a person or the routing AI).  Nothing is laid.
struct PlannerProbe
{
    Pt                    a{}, b{};
    std::string           layer;   ///< "" = every routable layer
    std::string           net;     ///< "" = no net (every net's copper blocks)
};

struct PlannerOptions
{
    bool                      on = false;
    std::string               ref;          ///< only connections with an end on this part
    std::optional<Box>        box;          ///< only connections with an end in this box
    double                    aloneMs = 6000;   ///< time for the single-connection searches (rest: "not tried")
    int                       maxRows = 120;
    std::vector<PlannerProbe> probes;
    bool probesOnly = false;   ///< only the probe lines: no plan of the open connections
};

/// pours: copper pours the router plans before it routes (ar_pours.cpp): the board's ground on the outer layers (and
/// the first inner layer), and each supply that carries a high current as a pour round a track as wide as the current
/// needs, or on an inner plane; layer changes through as many vias side by side as the current needs, and stitching
/// vias wherever a net is poured on two layers.
struct PourOptions
{
    bool                       on = false;
    bool                       hasNets = false;
    std::vector<std::string>   nets;          ///< only these nets are poured (ground by its name, the rest as supplies)
    JsMap<std::string, double> currents;      ///< amps a net carries (a host adds the Constraint Manager's)
    double                     tempRise = 10; ///< allowed temperature rise, K (IPC-2221, as the current DRC checks)
    double                     minCurrent = 1;///< a supply poured on its own: at least this many amps
    bool                       ground = true; ///< pour the board's ground
    double                     stitchSpacing = 0;   ///< mm between stitching vias of a ground poured on two layers; 0 = 4
    bool                       stitch = true; ///< stitching vias and via arrays
};

/// Vias a run adds to a net poured on two or more layers (Router::pourVias): beside each pad that carries a current,
/// as many as the current needs, then a grid at `spacing` (0 = none).
struct PourViaPlan
{
    std::string                         net;
    double                              spacing = 0;
    std::vector<std::pair<Pt, int>>     pads;   ///< where a current enters a layer, and how many vias it needs there
    std::vector<double>                 padR;   ///< each such place's radius (the pad's half diagonal, a via's radius)
};

/// One pour a run planned: a zone for the host to add (one layer; holes after the outline).
struct PlannedPour
{
    std::string                  net, role;    ///< role: "ground" or "power"
    std::string                  layer;
    std::vector<std::vector<Pt>> polygons;     ///< the outline, then its holes
    int                          priority = 0;
    double                       clearance = 0, minThickness = 0.25, thermalGap = 0.5, spokeWidth = 0.5;
    int                          padConnection = 1;   ///< ZONE_CONNECTION: 1 thermal, 2 solid, 3 thermal for THT only
};

/// What the pour planning did for one net.
struct PourNetReport
{
    std::string              net, role, source;   ///< source of the current: given, constraint manager, net class, pads
    double                   current = 0, rise = 10, width = 0, laidWidth = 0, viaAmps = 0;
    std::vector<std::string> layers, plane;       ///< layers poured; plane: the inner layer it has, if any
    int                      viasWanted = 0, viasPlaced = 0, stitchVias = 0;
    std::vector<std::string> notes;
};

/// route.ts RouteOptions (see there for what each does).
struct RouteOptions
{
    bool edgeRuns = false;
    // fence: boolean | { spacing, nets, returnVias }
    bool fenceOff = false;
    std::optional<double> fenceSpacing;
    std::vector<std::string> fenceNets;
    std::optional<bool> fenceReturnVias;
    // separate: boolean | { quiet, noisy, nearPads }
    bool separateOff = false;
    std::optional<double> sepQuiet, sepNoisy, sepNearPads;
    bool hasNets = false;
    std::vector<std::string> nets;        ///< only these nets; default every net with a missing connection
    std::vector<std::string> layers;      ///< copper layers tracks may use; default the signal layers
    bool allowVias = true;
    bool ripUp = true;
    std::string ripup;                    ///< "near" (default), "mincut", "ladder"
    std::optional<int> passes;            ///< whole-board attempts with a different order; default 3
    double pitch = 0;                     ///< force the grid pitch, mm
    std::optional<double> wLength, wVia, wBend45, wBend90, wWrongDir, wViaLevel, wExtraLevels, wMitre;   ///< weights
    std::optional<double> signalWidth, powerWidth;
    bool impedance = true;
    bool splitPairs = false;
    bool fanoutVias = false;
    PlanOptions plan;
    // escapes: boolean | number | { depth, spread, small }
    bool escapesSet = false, escapesOff = false;
    double escapeDepth = 0;
    std::optional<double> escapeSpread;
    bool escapeSmall = false;
    bool hasEscapeRows = false;
    std::vector<std::string> escapeRows;
    // fanoutLanes: boolean | number
    bool fanoutLanesOff = false;
    std::optional<double> fanoutLanes;
    bool matchLengths = true;
    std::vector<MatchSpec> match;
    std::optional<double> skewTolerance, maxAmplitude;
    bool pairs = true;
    std::optional<double> pairGap;
    bool pairEscape = true;
    std::optional<double> maxUncoupled;
    bool fewerVias = true;
    std::optional<double> maxViasPerConnection;
    std::optional<double> antennaBand;
    bool smallVias = true;
    bool bundle = true;
    bool planarFirst = true;
    std::optional<double> timeMs;
    bool zones = true;
    bool joinOwn = true;
    JsMap<std::string, std::vector<std::string>> groups;
    bool groupsFirst = true;
    bool criticalFirst = true;
    bool splitPlaneEnds = false;
    bool planeShortcuts = true;
    bool planeDrops = false;
    std::optional<double> planeCost;
    bool planes = false;
    std::vector<std::string> order;
    JsMap<std::string, NetPlan> netOpts;
    std::vector<KeepoutSpec> keepouts;
    bool explain = true;
    bool stitch = true;
    std::optional<int> connRips, blockerRips;
    ViewOptions view;
    PlannerOptions planner;
    /// Before the first pass, find the connections whose pad no track can leave on the board as it stands; they are
    /// named in the report and the passes spend nothing on them (the repair steps still try).
    bool precheck = true;
    /// A pass that would repeat the one before (the same connections failed, the same ones may change layer) is not run.
    bool earlyStop = true;
    /// When connections stay open the board is routed again, each run kept only when it leaves fewer open: once with
    /// the copper layers held back as planes (typed "power" in the stackup) open to tracks, then up to twice with the
    /// nets that stayed open first in the order.  Off: one run, as given.
    bool retryOpen = true;
    PourOptions pours;
    std::vector<PourViaPlan> pourVias;   ///< set by the pour planning for the run after it (not an option of its own)

    const NetPlan* planOf( const std::string& aNet ) const { return netOpts.get( aNet ); }
};

/// A new number for an anchor's point (route.ts compares the point arrays by identity).
int newPid();

/// route.ts PadThermal: how a pad meets a pour of its net: its size and turn, its zone connection (-1 = the zone's),
/// spoke angle and thermal gap (-1 = the zone's).
struct PadThermal
{
    double w = 0, h = 0, rot = 0;
    bool   circle = false, tht = false;
    int    conn = -1;
    double angle = 90, gap = -1, bw = -1;
};

/// route.ts spokeTips: the test points of a pad's four thermal spokes, from its centre (ar_router_pour.cpp).
std::vector<Pt> spokeTips( const PadThermal& pd, double aGrow );

struct Anchor
{
    Pt               p{};
    std::vector<int> layers;
    ShapeP           shape;
    int              cluster = 0;
    std::optional<int> grp;
    bool             plane = false;
    std::optional<double> narrow;
    std::optional<Pt> axis;
    int              pid = newPid();   ///< which point array this is: anchors that share one in route.ts share the number
    std::optional<PadThermal> pad;
};

using AnchorP = std::shared_ptr<Anchor>;

struct Stub
{
    Pt  a{}, b{};
    int l = 0;
    int from = 0;     ///< the pid of the anchor whose point starts the stub (route.ts: st[0] === e.p), else 0
};

using NodesP = std::shared_ptr<std::vector<Node>>;

struct Conn
{
    int        id = 0;
    std::string net;
    RuleClassP cls;
    AnchorP    a, b;
    double     len = 0;
    NodesP     nodes;
    std::vector<ObstacleP> shapes;
    std::vector<int>       viaCells;
    int        landed = -1, rips = 0;
    std::optional<Features> feat;
    std::vector<Stub> stubs;
    bool       zoneEnd = false;
    std::optional<std::pair<AnchorP, AnchorP>> ends;
    bool       stitch = false;
    bool       spoke = false;                   ///< feedThermals(): a track out along a thermal pad's spoke
    std::optional<int> planeOnly;
    bool       moot = false, pair = false;
    std::optional<std::string> why, pairOnly;   ///< pairOnly: a pair's connection whose coupled run could not be laid
    bool       sealed = false;                  ///< precheck(): no track can leave one of its pads on the board as it stands
    std::shared_ptr<Conn> partner;              ///< the other line of a pair that cannot be one coupled run
};

using ConnP = std::shared_ptr<Conn>;

struct Guide
{
    bool                 hasAllowed = false;
    std::vector<uint8_t> allowed;
    bool                 allowVias = true;
    double               maxVias = INF;
    bool                 twinHop = false;   ///< a USB data line: no via, but for the hop that joins a connector's twin pins
    std::vector<CellBox> avoid, viaAvoid;
    double               rank = INF, priority = 0;
};

struct Pour
{
    std::vector<U8> mask;      ///< per layer; an empty one = none
    double          width = 0, clr = 0, gap = 0, bw = 0.5;
    int             conn = 1;
};

struct NetInfo
{
    std::string key;
    RuleClassP  cls;
    std::vector<ConnP> conns;
    int         clusters = 0;
    std::optional<std::vector<Node>> zoneCells;
    int         zoneCluster = -1;
    Guide       guide;
    bool        hasAnchors = false;
    std::vector<AnchorP> anchors;
    std::function<AnchorP( const AnchorP& )> drop;
    std::optional<Pour> pour;
};

using NetInfoP = std::shared_ptr<NetInfo>;

/// A new item of the result: a track or a through / blind via.
struct RouteItem
{
    bool        via = false;
    double      x1 = 0, y1 = 0, x2 = 0, y2 = 0, width = 0;   ///< a track
    double      size = 0, drill = 0;                          ///< a via at (x1, y1)
    std::string layer;                                        ///< a track's layer
    std::vector<std::string> span;                            ///< a via's first and last layer when it is not through
    std::string net;
    int         conn = 0;
};

struct ConnEnd
{
    double x = 0, y = 0;
    std::optional<std::string> pad;
};

struct ConnReport
{
    std::string net;
    ConnEnd     from, to;
    bool        routed = false;
    double      length = 0;
    int         vias = 0, bends = 0;
    std::vector<std::string> layers;
    double      detourRatio = 0;
    std::optional<std::string> reason, detail;
    bool        hasBlockedBy = false;
    std::vector<std::string> blockedNets, blockedItems;
};

struct ImpedanceReport
{
    std::vector<std::string> nets;
    double      target = 0;
    bool        differential = false;
    std::string layer, model;
    std::optional<double> width, gap, achieved;
    bool        applied = false;
    std::optional<std::string> note;
};

struct MatchMember
{
    std::vector<std::string> nets;
    double before = 0, length = 0;
    bool   matched = false;
    std::optional<std::string> note;
};

struct MatchReport
{
    std::string group;
    double      target = 0, tolerance = 0;
    std::vector<MatchMember> members;
};

struct PairReport
{
    std::string p, n;
    bool        coupled = false;
    std::optional<std::string> layer, reason;
    std::optional<double> width, gap, lengthP, lengthN, skew, uncoupled;
    std::optional<int>    vias;
};

struct DomainReport
{
    JsMap<std::string, std::string> kinds;
    double quiet = 0, noisy = 0;
    std::vector<std::string> relaxed;
};

struct FenceReport
{
    std::string net, ground;
    int         fence = 0, returns = 0;
    double      spacing = 0;
    std::optional<std::string> note;
};

struct FanReport
{
    int escapes = 0, ring = 0, via = 0, used = 0;
    std::vector<Boxed> boxed;
    std::optional<int>  rows;
    std::optional<bool> kept;
    std::optional<std::array<int, 2>> open;
    bool noteOnly = false;     ///< only kept and open are set (the note of the two runs)
};

struct Progress
{
    int done = 0, total = 0, routed = 0, pass = 0;
    std::string net;
};

struct Failed
{
    std::string net;
    Pt          a{}, b{};
};

struct GroupReport
{
    int clusters = 0, inside = 0, insideRouted = 0, insideVias = 0;
    std::vector<std::string> critical;
    JsMap<std::string, std::vector<std::string>> members;
};

/// A connection the precheck found closed in before anything was routed.
struct SealedReport
{
    std::string net, pad, detail;
    Pt          p{};
};

/// One offender of the exact check at the end of a run (validate()): its copper was taken off again.
struct SelfCheckHit
{
    std::string net, other;
    double      gap = 0, need = 0;
};

struct RouteResult
{
    std::vector<std::string>  log;          ///< the run's log, a line per step
    std::vector<SealedReport> sealed;
    std::vector<SelfCheckHit> selfCheck;    ///< what the exact check took off (none on a clean run)
    int                       selfChecked = 0;
    std::string               stopped;      ///< "" a full run, "deadline" the time allowance ran out, "stopped" the host stopped it
    std::vector<std::string>  heldLayers;   ///< copper layers left to the planes (typed "power"), no track was laid there
    std::vector<std::string>  copperLayers; ///< every copper layer of the board, top first
    /// The second run with the held layers open to tracks (Route()): which layers, whether it was kept, open before/after.
    struct LayersOpened { bool tried = false; std::vector<std::string> layers; bool kept = false; int open[2] = { 0, 0 }; } layersOpened;
    /// The runs with the nets that stayed open routed first (Route()): how many, whether one was kept, open before/after.
    struct FailedFirst { int rounds = 0; bool kept = false; int open[2] = { 0, 0 }; } failedFirst;
    std::vector<RouteItem> items;
    int    total = 0, routed = 0;
    std::vector<Failed> failed;
    int    segments = 0, vias = 0;
    double length = 0, ms = 0;
    int    passes = 0, zoneEnds = 0, zoneCovered = 0;
    std::optional<std::vector<PairReport>>      pairs;
    std::optional<std::vector<ImpedanceReport>> impedance;
    std::optional<std::vector<MatchReport>>     matched;
    double gridPitch = 0;
    int    gridW = 0, gridH = 0;
    std::vector<std::string> gridLayers;
    int    nets = 0;
    std::vector<ConnReport> connections;
    std::optional<DomainReport> domains;
    std::optional<std::vector<FenceReport>> fences;
    std::optional<GroupReport> groups;
    std::optional<FanReport>   fanout;
    std::optional<LadderReport> ladder;
    nlohmann::json plan, view, planner;
    std::vector<PlannedPour>   pours;      ///< zones to add (pours option)
    std::vector<PourNetReport> pourNets;
};

/// What a shape came too close to in clearOf().
struct Why
{
    std::string net;
    double      gap = 0, need = 0;
};

struct SmallVia
{
    double viaD = 0, viaDrill = 0;
};

/// An escape of the fan-out as it lies on the board: the anchors it moved, its copper, and the anchors as they were.
struct Laid
{
    EscapeP                e;
    std::vector<AnchorP>   anchors;
    std::vector<ObstacleP> obs;
    std::vector<Anchor>    orig;
};

struct OEntry
{
    ObstacleP o;
    Box       bb{};
};

struct Lead
{
    Pt     e{};
    double s = 0;
};

/// One end of a pair that leaves its pads uncoupled: the two points where the lines come side by side (they stand
/// in for the pads from there on), and each line's own track from its pad to its point.
struct EscEnd
{
    AnchorP         P, N;
    std::vector<Pt> legP, legN;
    double          len = 0;
};

struct PairEsc
{
    int    l = 0;
    EscEnd a, b;
};

struct PairLaid
{
    std::vector<Pt>   c;
    int               l = 0;
    double            w = 0, d = 0, clr = 0, sgn = 0;
    std::vector<Lead> lead;
    std::vector<std::pair<Pt, Pt>> tuned;
};

struct Pair
{
    NetInfoP p, n;
    ConnP    cp, cn;
    bool     swap = false;
    std::optional<PairLaid> laid;
    std::optional<PairEsc>  esc;
};

using PairP = std::shared_ptr<Pair>;

struct PairEnds
{
    AnchorP Pa, Pb, Na, Nb;
};

struct PairTracks
{
    std::string     why;
    std::vector<Pt> tp, tn;
};

struct Meander
{
    std::vector<Pt> pts;
    double          gain = 0;
};

struct MeanderGeom
{
    double S = 0, ch = 0, Amin = 0, Amax = 0, m = 0, hmin = 0;
};

struct Found
{
    ProbeResult      res;
    JsMap<int, int>  owner;
    bool             flip = false;
    std::optional<Pt> esc[2];
    bool             zoneEnd = false;
};

struct PlanOpts
{
    std::optional<double> tile, iters;
    double layerCost = 0, outside = 0;
    bool   mask = false, vias = false;
    double open = 0;
    std::string steer;
    bool   order = true, rip = true;
    const JsMap<std::string, std::vector<std::vector<PathPt>>>* paths = nullptr;
    double ring = 0;
    bool   strict = false;
};

struct RepairSnap
{
    RuleClassP             cls;
    NodesP                 nodes;
    std::vector<ObstacleP> shapes;
    std::vector<int>       viaCells;
    int                    landed = -1;
    std::optional<Features> feat;
    std::vector<Stub>      stubs;
    bool                   zoneEnd = false;
};

using RepairSnaps = std::vector<RepairSnap>;

struct ReplanUndo
{
    JsMap<int, std::optional<Corridor>> cors;
    std::vector<std::array<double, 5>>  book;
};

struct Explain
{
    std::optional<std::string> reason, detail;
    bool                       hasBlockedBy = false;
    std::vector<std::string>   nets;
};

struct DroppedHit
{
    std::string net, other;
    double      gap = 0, need = 0;
    Shape       shape, against;
    bool        stub = false;
};

struct FenceVia
{
    Pt          p{};
    std::string net;
    RuleClassP  cls;
};

/// route.ts Starved: a thermal pad KiCad's DRC would call starved on a layer (pourState): S spokes reach fill that
/// joins something, need is the board's minimum; tips are its spokes' ends with the piece each reaches (lone: an island
/// only this pad touches).
struct StarvedTip
{
    int  ix, iy;
    Pt   d;
    bool lone;
    int  id;
};

struct Starved
{
    AnchorP                 a;
    int                     l;
    int                     S;
    int                     need;
    std::vector<StarvedTip> tips;
};

struct PourState
{
    mutable std::vector<int>   parent;
    int                        main = 0;
    std::vector<Node>          cells;
    std::map<const Conn*, int> node;
    std::vector<Starved>       starved;

    int root( int i ) const;
    int connRoot( const Conn* c ) const;
};

struct Stat
{
    int noSoft = 0, noBlockers = 0, tooMany = 0, ripped = 0, ripLimit = 0, cornersCut = 0, planeShortcuts = 0, cuts = 0, noCut = 0,
        cutRipped = 0, combed = 0, necked = 0, necksCut = 0, unescaped = 0, replans = 0, replanBooked = 0, replanConns = 0, fine = 0, viasSaved = 0,
        deadEnds = 0, stitched = 0, stitchFailed = 0, stubsRemoved = 0, joinedOwn = 0, thermalTracks = 0;
};

struct PlanStat
{
    int inside = 0, outside = 0, givenInside = 0;
};

std::vector<Node> simplify( const std::vector<Node>& nodes );

class Router
{
public:
    Router( const MDoc& aDoc, const RouteOptions& aOpts );

    RouteResult run( const std::function<void( const Progress& )>& aProgress );
    RouteResult result();
    nlohmann::json viewReport();
    nlohmann::json plannerReport();
    std::vector<std::string> boxedRows();

    struct Where
    {
        Pt                 p{};
        std::vector<ConnP> blockers;
    };

    const MDoc&      m;
    const MSettings& s;
    RouteOptions     opts;

    Grid                  G;
    U8                    rim;
    std::vector<NetInfoP> nets;
    std::vector<ConnP>    conns;
    std::vector<double>   pref;
    Weights               W;
    bool                  allowVias = true;
    bool                  tight = false;   ///< while a fine-pitch row is laid again in pin order
    bool                  stopped = false;
    // The run as a job (analysis_job.h): its log, and what a host hears and may answer while it runs.  A host sets the
    // three functions when it hears of the router (Route()'s aOnRouter); the lines said before that are in logLines.
    std::vector<std::string>                  logLines;
    std::function<void( const std::string& )> onLog;
    std::function<void( int, bool )>          onPass;   ///< a pass ended: its number, and whether it is the best so far
    std::function<bool()>                     onPoll;   ///< asked between searches; true stops the run, which keeps its best
    bool                                      deadline = false;   ///< the time allowance ended the run
    std::vector<SealedReport>                 sealedPads;
    int                                       selfChecked = 0;
    void say( const std::string& aLine );
    void precheck();
    int                   zoneCovered = 0;
    std::vector<DroppedHit> dropped;
    Stat                  stat;
    double                ms = 0;
    int                   passes = 0;
    double                workSteps = 0;

    std::optional<FanReport> fanReport, fanNote;
    std::vector<std::string> heldLayers;   ///< copper layers not routed on because the stackup types them "power"

    // build
    JsMap<std::string, NetInfoP>     netMap;
    JsMap<std::string, std::string>  padNames;
    /// route.ts place: the via cells each laid connection's vias hold off (hole to hole), as counted
    std::map<const Conn*, std::vector<std::vector<int>>> viaHoles;
    double holeGap = 0, maxViaDrill = 0;
    JsMap<std::string, std::string>  groupOf;
    JsMap<std::string, double>       zWidth, zGap;
    std::vector<Laid>                laid;
    std::optional<std::unordered_map<int64_t, std::vector<const OEntry*>>> oidx;
    std::vector<std::unique_ptr<OEntry>> oentries;
    double                           sepQuietGap = 0, sepNoisyGap = 0;
    std::optional<std::vector<PairP>> pairList;
    JsMap<std::string, PairReport>   pairReports;
    std::vector<ImpedanceReport>     zReports;
    std::vector<MatchReport>         matchReports;
    std::vector<FenceVia>            fenceVias;
    std::vector<FenceReport>         fenceReports;
    std::vector<ObstacleP>           fenceShapes;
    std::vector<FenceVia>            pourViaList;   ///< pourStitch(): stitching vias and via arrays
    JsMap<std::string, std::array<int, 3>> pourViaCount;   ///< per net: placed beside pads, wanted there, grid
    JsMap<int, std::string>          ruleHit;
    JsMap<int, Explain>              reports;
    std::optional<JsMap<std::string, Pt>> refPads;
    std::vector<ObstacleP>           escapeObs;
    std::vector<ObstacleP>           spokeObs;   ///< route.ts spokeObs: thermal spokes kept free (build)
    int                              fanned = 0;
    std::set<std::string>            xtalNets, feedNets, pairNets;
    std::vector<std::string>         planeLayers;
    JsMap<std::string, FanRow>       rows;
    JsMap<std::string, std::string>  kindMemo;
    std::optional<bool>              domains;

    // the global plan
    PlanStat                         planStat;
    JsSet<std::string>               givenOut;
    std::vector<std::string>         givenMissed;
    RuleClassP                       planRef;
    std::optional<PlanResult>        gplan;
    std::vector<std::array<double, 5>> booked;
    std::optional<ReplanUndo>        replanUndo;

    // repair
    std::unique_ptr<Ladder<RepairSnaps>> ladderRun;
    std::optional<LadderReport>      ladderRep;
    JsSet<std::string>               relaxed;
    bool                             relax = false;
    double                           viaCap = INF;
    int                              extraVias = 0;
    bool                             noSteer = false;
    ConnP                            cur;
    bool                             curSoft = false;
    JsMap<int, double>               ripHist;
    double                           wmin = 0;

    const std::vector<const OEntry*>* oidxAt( double x, double y ) const;

    JsMap<std::string, std::vector<ObstacleP>> collectObstacles();
    std::optional<CellBox> cellBox( const Box& b ) const;
    void build();
    JsMap<std::string, FanRow> fineRows();
    void fanout();
    RuleClassP classFor( const std::string& netKey, double cap = INF, double want = 0, bool smallViaWanted = false );
    std::optional<SmallVia> smallVia( double viaD, double viaDrill ) const;
    std::string kindOf( const std::string& netKey );
    std::string kindFor( const std::string& netKey );
    double signalWidth( const Conn& c );
    double powerWidth( const std::string& netKey );
    double ownWidth( const std::string& netKey );
    double viaBudget( const Conn& c, const Guide& gd );
    std::string groupFor( const Conn& c );
    Guide guideFor( const std::string& netKey );
    ConnP adhoc( const std::string& netKey, const Anchor& a, const Anchor& b );
    NetInfoP netOf( const std::string& key ) const;
    void lift( const NetInfo& net, int sign, RuleClassP cp = nullptr );
    void place( const Conn& conn, int sign );
    Pt mm( int ix, int iy ) const;

    std::optional<Terminal> access( const Anchor& a, const std::vector<U16>& maps, const std::vector<uint8_t>* aRt = nullptr );
    std::optional<Terminal> escape( const Anchor& a, const std::vector<U16>& maps, const std::vector<int>& layers );
    double roomAt( const Anchor& a, const std::string& net );
    void index();
    bool clearOf( const Shape& shape, int layer, const std::string& net, double clr, Why* why = nullptr );
    std::vector<int> components( const NetInfo& net );
    void cellsOf( const Conn& conn, std::vector<Node>& out, JsMap<int, int>& owner );
    std::optional<Pt> outward( const Anchor& a );
    std::string padName( const Pt& p );
    void sizeForImpedance( const std::vector<std::string>& keys );
    std::vector<PairP> findPairs();

    void layPairs();
    std::string layPairVias( Pair& pr );
    double pairWidth( const Pair& pr, const std::vector<Pt>& t, int k, double w, double clr );
    PairTracks pairTracks( Pair& pr, const std::vector<Pt>& c, int l, double w, double d, double clr, double sgn, const std::vector<Lead>& lead );
    PairEnds pairEnds( const Pair& pr );
    std::optional<EscEnd> escapeEnd( Pair& pr, bool end, int l, const RuleClassP& wide, double w, double d, double clr );
    std::string layPair( Pair& pr );
    std::string layPairOnce( Pair& pr );
    std::vector<Pt> humps( const Pt& a, const Pt& b, int n, double A, double S, double ch, double side );
    std::vector<Pt> bumps( const Pt& a, const Pt& b, int n, double h, double r, double side );
    std::vector<Meander> meanders( const Pt& a, const Pt& b, double L, double left, double tol, const MeanderGeom& g );
    static double lenOf( const Conn& c );

    bool clearOfOwn( const ConnP& c, const std::vector<ObstacleP>& keep, int i, const std::vector<ObstacleP>& add, int layer, double clr );
    bool inPairPattern( const ConnP& c, const Obstacle& o );
    double extend( const ConnP& c, double extra, double tol );
    bool centreCrosses( const std::vector<Pt>& c, int n0, int n, double need );
    double extendPair( Pair& pr, double extra, double tol );
    void tune();

    std::optional<Found> find( const ConnP& conn, bool soft = false, std::vector<Features>* collect = nullptr );
    std::optional<Found> findInner( const ConnP& conn, bool soft, std::vector<Features>* collect, const NetInfoP& net );
    PlanOpts planOpts() const;
    int contested( const Conn& c ) const;
    double minPadPitch() const;
    void planGlobal();
    std::vector<PlanGiven> givenPaths( const std::vector<ConnP>& open, const std::vector<PlanConn>& pcs, const PlanOpts& po );
    nlohmann::json planReport();

    U8 corridorMask( const Corridor& cor, const std::vector<Pt>& ends, double open, const Win& win );
    std::vector<Node> mitre( const std::vector<Node>& nodes, const std::vector<U16>& maps );
    void unsquare();
    void commit( const ConnP& conn, const Found& found );
    void rip( const ConnP& conn, std::vector<ConnP>* out = nullptr );
    std::vector<ConnP> blockers( const Conn& conn, const ProbeResult& res );
    double ripPrice( const Conn& o );
    std::optional<std::vector<ConnP>> cutFor( const ConnP& conn, const std::function<bool( const ConnP& )>& wall );
    std::optional<std::vector<ConnP>> cutForInner( const ConnP& conn, const std::function<bool( const ConnP& )>& wall, const NetInfoP& net );
    bool fits( const Conn& conn, const ProbeResult& res );

    RepairSnaps snapOf() const;
    void back( const RepairSnaps& snap );
    bool lay( const ConnP& c );
    int routedCount() const;
    void repair( const std::function<bool()>& timeUp );
    bool ladder( const std::function<bool()>& timeUp, const std::function<bool( const ConnP& )>& cut );

    bool rescueOne( const ConnP& c, RescueRung rung );
    bool unescape( const ConnP& c, const std::function<bool()>& layIt );
    Where whereOf( const ConnP& c );
    std::vector<int> contesting( const ConnP& c );
    PlanConn planConnOf( const Conn& c ) const;
    std::optional<std::vector<int>> replan( const std::vector<ConnP>& failed );
    void replanned( bool keep );
    bool fineLay( const ConnP& conn );
    void fewerVias( const std::function<bool()>& timeUp );

    void planeShortcuts( const std::function<bool()>& timeUp );
    std::optional<PourState> pourState( const NetInfo& net, bool strict = false );
    void stitch( const std::function<bool()>& timeUp );
    void feedThermals( NetInfo& net );
    bool crossesOwn( const NetInfo& net, int l, const Pt& p, const Pt& q );
    void widen();

    void validate();
    void joinOwn();
    void fence();
    void pourStitch();
    void explain();
    GroupReport groupReport();
    std::optional<DomainReport> domainReport();
};

/// Route a board: one run, or two when fine-pitch rows stay boxed in (see ar_router_result.cpp).  `aOnRouter` hears of
/// each Router as it starts, and of nullptr when the last has finished (setting its `stopped` ends the run).
RouteResult Route( const MDoc& aDoc, const RouteOptions& aOpts, const std::function<void( const Progress& )>& aProgress = nullptr,
                   const std::function<void( Router* )>& aOnRouter = nullptr );

/// Route with the pours option: plan the pours, lay the high-current supplies first, then route the rest round them
/// (ar_pours.cpp; Route() hands over to it).
RouteResult RouteWithPours( const MDoc& aDoc, const RouteOptions& aOpts, const std::function<void( const Progress& )>& aProgress,
                            const std::function<void( Router* )>& aOnRouter );

/// The currents the board's Constraint Manager gives its nets (its .kicad_dru), for the nets the options give none.
void AddConstraintCurrents( const BOARD* aBoard, PourOptions& aPours );

/// The options from the JSON of a request (route.ts RouteOptions), and a result as JSON.
RouteOptions   OptionsFromJson( const nlohmann::ordered_json& aJson );
nlohmann::json ResultToJson( const RouteResult& aResult );
/// What is wrong with a request's options: [{ "field", "message" }], empty when they are all known and of the right type.
nlohmann::json ValidateOptions( const nlohmann::ordered_json& aJson );

/// The board model as JSON (to compare with the web's), and the analysis kind "autoroute":
/// { "kind": "autoroute", "options"?: RouteOptions, "dump"?: "model" }.
nlohmann::json ModelToJson( const MDoc& aDoc );
nlohmann::json AutorouteJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// kind "route_plan": {nets?, ref?, box?, probes?: [{from, to, layer?, net?}], time_s?} answers the Route Planner's
/// report (ar_router_planner.cpp): each open connection with its corridor, exits, whether it routes alone and what
/// blocks it, the order to route in, the congested places, and what blocks each probe line.
nlohmann::json RoutePlanJson( const BOARD* aBoard, const nlohmann::json& aRequest );
/// The same on a board model read earlier (ReadModel), so a dialog can read the board on the main thread and plan on a worker.
nlohmann::json RoutePlanOnModel( const MDoc& aDoc, const nlohmann::json& aRequest );

} // namespace AR
} // namespace ANALYSIS

#endif
