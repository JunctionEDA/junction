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
 * @file si_topology.h
 * A routed net read out as the circuit a signal integrity simulator solves (the web editor's
 * server/web/domains/pcb/sim/si-topology.ts, line for line): every track a transmission line with the impedance and
 * delay its width and layer give on the board's stackup, every via barrel a short line between the layers it joins,
 * the pads where the lines meet, the parts in series along the way (a series termination, an AC coupling capacitor:
 * the net beyond them is followed too) and the parts from the net to ground or a supply.  The waveform (si_wave) and
 * channel (si_channel) engines both work on this.  It also finds where the tracks of other nets run beside the net,
 * and solves the coupling of two tracks side by side (si-coupling.ts).
 *
 * The controlled impedance formulas (router/impedance.ts: Hammerstad's microstrip, the IPC-2141 stripline) are here
 * too, on the stackup as the web editor reads it.
 */

#ifndef SI_TOPOLOGY_H
#define SI_TOPOLOGY_H

#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "board_physics.h"

namespace ANALYSIS
{

// ---------------------------------------------------------------- the stackup and controlled impedance

struct STACKUP_LAYER
{
    std::string name;
    bool        copper = false;
    double      thickness = 0;
    double      er = 1;
    double      tand = 0.02;
};

/// Board Setup > Physical Stackup (a dielectric of sublayers as one, thickness-weighted er), or the usual build for
/// the copper layer count and the board's thickness when the board has none (router/impedance.ts stackupOf).
struct STACKUP
{
    std::vector<STACKUP_LAYER> layers;
    bool                       assumed = false;
};

STACKUP StackupOf( const PHYSICS& aPhys );

/// What a track on a copper layer runs over: microstrip over the nearest plane, stripline between two.
struct TRACE
{
    bool                     stripline = false;
    double                   h = 0, b = 0, t = 0, er = 4.5;
    std::string              layer;
    std::vector<std::string> reference;
};

std::optional<TRACE> TraceOn( const STACKUP& aStack, const std::string& aLayer );
double               Z0( const TRACE& aTrace, double aWidth );
double               Zdiff( const TRACE& aTrace, double aWidth, double aGap );

/// The stackup as heights (integrity-base.ts boardStack, built from StackupOf).
struct TSTACK
{
    struct CU
    {
        std::string name;
        double      t = 0.035, z = 0;
    };
    struct DIEL
    {
        std::string name;
        double      t = 0.2, er = 4.4, z = 0, tand = 0.02;
    };

    std::vector<CU>   cu;
    std::vector<DIEL> diel;
    bool              assumed = false;

    const CU* Cu( const std::string& aName ) const;
    /// The dielectric between two copper layers: thickness and thickness-weighted er.
    void      Between( const std::string& a, const std::string& b, double& h, double& er ) const;
};

TSTACK BoardStack( const STACKUP& aStack );

// ---------------------------------------------------------------- parts and nets by name

/// A part's value in SI units (em-model.ts parseValue): 4R7, 100n, 2.2uF, 1k5; nullopt when it cannot be read.
std::optional<double> ParseValue( const std::string& aRaw, char aKind );
/// Also from a part-number style value (R0402_39R2_1%_0.063W: 39.2 ohm).
std::optional<double> PartValue( const std::string& aRaw, char aKind );

struct PAIR_NAME
{
    std::string base;
    int         pol = 1;
};

/// The pair a net's name says it is half of (USB_DP / USB_DN, CK_P / CK_N, D0+ / D0-).
std::optional<PAIR_NAME> PairName( const std::string& aNet );
/// Its partner on the board, "" when there is none.
std::string PartnerNet( const PHYSICS& aPhys, const std::string& aNet );

// ---------------------------------------------------------------- the topology

class TOPOLOGY_ERROR : public ANALYSIS_ERROR
{
public:
    explicit TOPOLOGY_ERROR( const std::string& aWhat ) : ANALYSIS_ERROR( aWhat ) {}
};

struct TNODE
{
    int                      id = 0;
    double                   x = 0, y = 0;
    std::vector<std::string> layers;
    std::string              net;
    int                      pad = -1;   ///< index into PHYSICS::pads
    int                      via = -1;   ///< index into PHYSICS::vias
    std::string              label;
};

struct TEDGE
{
    int         a = 0, b = 0;
    bool        series = false;   ///< a part in series, else a line
    double      z0 = 0, td = 0, rdc = 0, len = 0;
    int         via = 0;          ///< a via barrel's piece: its via's number (from 1)
    std::string what;             ///< "track", "via" or "part"
    std::string layer;
    double      w = NAN, t = 0;
    double      eeff = 1, er = 1, tand = 0;
    std::optional<TRACE> trace;
    std::string ref;
    std::optional<double> R, L, C;
};

struct TLOAD
{
    int                   node = 0;
    std::string           ref;
    std::optional<double> R, C, L;
    double                rail = 0;   ///< volts (0: ground)
    std::string           railNet;
};

enum class PIN_ROLE
{
    CHIP,
    CONNECTOR,
    PROTECT,
    CRYSTAL,
    SWITCH,
    TEST
};

struct TPIN
{
    int         node = 0;
    int         pad = -1;
    std::string name, ref, pintype;
    std::string padNet, padNumber;
    bool        chip = false;
    PIN_ROLE    role = PIN_ROLE::CHIP;
};

struct TOPOLOGY
{
    std::vector<std::string> nets;
    std::vector<TNODE>       nodes;
    std::vector<TEDGE>       edges;
    std::vector<TLOAD>       loads;
    std::vector<TPIN>        pins;
    TSTACK                   stack;
    STACKUP                  stackup;
    std::vector<std::string> notes;
    std::vector<std::string> pours;
};

PIN_ROLE RoleOf( const PHYS_FP& aFp );

/// A via barrel's impedance: a coaxial line from the drill out to the antipad.
double ViaZ( double aDrill, double aSize, double aEr );

/// The nets reached from `net` through parts in series, at most `hops` parts away, and those parts.
void ChainNets( const PHYSICS& aPhys, const std::string& aNet, std::vector<std::string>& aNets,
                std::vector<int>& aSeries, int aHops = 3 );

/// The net (and the nets beyond its series parts unless `follow` is false) as lines, parts and pins.
TOPOLOGY NetTopology( const PHYSICS& aPhys, std::string aNet, bool aFollow = true );

struct ENDS
{
    TPIN              driver;
    std::vector<TPIN> receivers;
};

/// Which pins drive and which receive, from the arguments or else from the pins' types and parts.
ENDS PickEnds( const TOPOLOGY& t, const std::string& aDriver = "", const std::vector<std::string>& aReceivers = {} );

std::set<int> Reached( const TOPOLOGY& t, int aFrom );

struct PATH_STEP
{
    int  edge = 0;
    bool fwd = true;
};

/// The path of edges from one node to another (breadth first); nullopt when they are not joined.
std::optional<std::vector<PATH_STEP>> PathBetween( const TOPOLOGY& t, int aFrom, int aTo );

/// One stretch of a net as a signal sees it: a run of track of one layer and width, a via (all of its barrel the
/// signal passes) or a part in series, with where it starts and ends (si-topology.ts NetSection).
struct NET_SECTION
{
    std::string           what;    ///< track, via, stub (a track leading nowhere) or part
    std::string           route;   ///< the receiver it leads to, or "branch"
    std::string           layer;
    double                len = 0, z0 = 0, tdPs = 0;
    std::optional<double> width;
    double                from[2] = { 0, 0 }, to[2] = { 0, 0 };
    std::optional<int>    stepPct;   ///< the change of impedance from the section before it, %
    std::string           ref;
};

/// The net's sections in the order the signal meets them: from the driver to each receiver (the first receiver's
/// path, then what the others add), then the side branches.
std::vector<NET_SECTION> NetSections( const TOPOLOGY& t, int aFrom, const std::vector<std::pair<int, std::string>>& aReceivers );

struct PATH_DELAY
{
    double td = 0, len = 0;
    int    vias = 0;
};

PATH_DELAY PathDelay( const TOPOLOGY& t, const std::vector<PATH_STEP>& aPath );

// ---------------------------------------------------------------- tracks of other nets beside the net's own

struct COUPLED_RUN
{
    std::string          aggressor, layer;
    double               len = 0, gap = 0, w = 0, wa = 0;
    PT                   at, to;
    std::optional<TRACE> trace;
};

struct RUN_OPTIONS
{
    std::optional<double>    maxGap;
    double                   minLen = 0.5;
    std::vector<std::string> only;   ///< empty: every net
    bool                     hasOnly = false;
};

std::vector<COUPLED_RUN> CoupledRuns( const PHYSICS& aPhys, const std::vector<std::string>& aVictimNets,
                                      const RUN_OPTIONS& aOptions = {} );

/// The coupling of two tracks side by side from a 2D field solve of the cross-section (si-coupling.ts).
struct COUPLING
{
    double kb = 0, kf = 0, cm_c = 0, lm_l = 0;
};

COUPLING Coupling( const TRACE& aTrace, double aWidth, double aGap );

} // namespace ANALYSIS

#endif
