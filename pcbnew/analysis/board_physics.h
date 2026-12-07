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
 * @file board_physics.h
 * What the board analyses (DC voltage drop, thermal map, signal integrity) read off a board, in millimetres with Y
 * down: the copper of every net on every copper layer (pads, tracks and arcs, vias, zone fills), the parts with their
 * fields, the Edge.Cuts outline and the stackup as heights.  Read once from a BOARD and then used without touching it,
 * so a run can go on a worker thread while the board stays editable.
 *
 * These are the C++ core of the analyses that the web editor first had in TypeScript
 * (server/web/domains/pcb/sim/integrity-base.ts, ir-drop.ts, thermal.ts); the desktop dialogs and the wasm engine's
 * jx_analysis export both run this code.
 */

#ifndef BOARD_PHYSICS_H
#define BOARD_PHYSICS_H

#include <cmath>
#include <array>
#include <cstdint>
#include <map>
#include <memory>
#include <set>
#include <stdexcept>
#include <string>
#include <vector>

#include <layer_ids.h>

class BOARD;
class PAD;

namespace ANALYSIS
{

/// An analysis that cannot run on this board, with a sentence for the person.
class ANALYSIS_ERROR : public std::runtime_error
{
public:
    explicit ANALYSIS_ERROR( const std::string& aWhat ) : std::runtime_error( aWhat ) {}
};

struct PT
{
    double x = 0, y = 0;
};

using RING = std::vector<PT>;
using RINGS = std::vector<RING>;

double R2( double v );
double R3( double v );

/// "%g"-like number for messages (at most 3 decimals, no trailing zeros).
std::string Num( double v, int aDecimals = 3 );

/// The net's name without the root sheet's "/".
std::string Bare( const std::string& aNet );
bool        IsGround( const std::string& aNet );
/// A rail or ground by its name (router/netkind.ts isSupply).
bool        IsSupply( const std::string& aNet );
/// The voltage a rail's name says (3V3, +3.3V, 1V8, VCC_5V, 12V; VBUS 5, VBAT 3.7); < 0 when it does not say.
double      VoltsOf( const std::string& aNet );

struct CU_LAYER
{
    std::string  name;
    PCB_LAYER_ID id = UNDEFINED_LAYER;
    int          index = 0;   ///< its place among the board's copper layers, top first
    double       t = 0.035;   ///< copper thickness, mm
    double       z = 0;       ///< its top face below the top of the board, mm
};

struct DIEL_LAYER
{
    std::string name;
    double      t = 0.2, er = 4.4, z = 0, tand = 0.02;
};

struct STACK
{
    std::vector<CU_LAYER>   cu;
    std::vector<DIEL_LAYER> diel;
    double                  total = 0;
    bool                    assumed = false;   ///< the board has no stackup of its own
    std::string             text;              ///< "F.Cu 0.035, dielectric 1 1.51 er 4.5, B.Cu 0.035"

    const CU_LAYER* Cu( const std::string& aName ) const;
};

struct PHYS_FP;

struct PHYS_PAD
{
    const PAD*  pad = nullptr;
    int         fp = -1;          ///< index into PHYSICS::footprints
    std::string number, net, pinFunction;
    std::string pinType;          ///< the schematic pin's electrical type ("output", "bidirectional", ...)
    double      x = 0, y = 0;
    double      w = 0, h = 0;     ///< the pad's own size (unrotated)
    bool        thruHole = false; ///< plated through hole
    double      drill = 0;        ///< the smaller side of the hole, mm
    std::vector<bool> on;         ///< per copper layer index

    std::string Name( const struct PHYSICS& aPhys ) const;   ///< "U2.5"
};

struct PHYS_FP
{
    std::string ref, value, lib;
    double      x = 0, y = 0;
    bool        back = false;
    bool        dnp = false;
    std::vector<std::pair<std::string, std::string>> fields;
    std::vector<int> pads;
    /// its non-plated holes (x, y, w, h): no copper, but part of the part's pad field
    std::vector<std::array<double, 4>> npth;

    /// The first non-empty field whose name matches the regex (case-insensitive), "" when none.
    std::string Field( const std::string& aRegex ) const;
};

struct PHYS_TRACK
{
    std::string net;
    int         li = 0;      ///< copper layer index
    double      w = 0;
    double      x1 = 0, y1 = 0, x2 = 0, y2 = 0;
    bool        arc = false;
    double      cx = 0, cy = 0, r = 0, a0 = 0, sweep = 0;   ///< an arc: the point at u is c + r (cos, sin)(a0 + sweep u)

    PT     At( double u ) const;
    double Length() const;
    /// The point nearest to (x, y): its fraction along the track, the point and its distance from the centre line.
    void   Nearest( double x, double y, double& u, PT& p, double& d ) const;
};

/// (backdrill (size s) (layers start end)) or (tertiary_drill ...) on a via: KiCad's secondary and tertiary drills.
struct PHYS_BACKDRILL
{
    std::string key;            ///< "backdrill" or "tertiary_drill"
    double      size = 0;
    std::string start, end;     ///< copper layer names: the drilling side and the last layer it cuts
};

struct PHYS_VIA
{
    std::string      net;
    std::string      id;       ///< the via's KIID
    double           x = 0, y = 0, size = 0, drill = 0;
    std::vector<int> layers;   ///< copper layer indexes it passes, sorted
    std::vector<PHYS_BACKDRILL> backdrills;
};

/// A rule area (keep-out) of the board or of a footprint: its outline, its copper layers and what it keeps out.
struct PHYS_KEEPOUT
{
    RING              pts;
    std::vector<bool> on;        ///< per copper layer index
    bool              noPour = false, noTracks = false;
    double            x0 = 0, y0 = 0, x1 = 0, y1 = 0;
};

struct PHYS_FILL
{
    std::string net;
    int         li = 0;
    RINGS       rings;   ///< outlines and holes, even-odd
};

struct PHYSICS
{
    const BOARD*            board = nullptr;   ///< the board it was read from (the EM model reads its copper)
    std::vector<CU_LAYER>   copper;   ///< same as stack.cu, in the board's order
    STACK                   stack;
    std::vector<PHYS_FP>    footprints;
    std::vector<PHYS_PAD>   pads;
    std::vector<PHYS_TRACK> tracks;
    std::vector<PHYS_VIA>   vias;
    std::vector<PHYS_FILL>  fills;
    std::vector<PHYS_KEEPOUT> keepouts;
    RINGS                   outline;          ///< Edge.Cuts as closed rings, empty when it has none
    int                     unfilledZones = 0;
    double                  thickness = 1.6;   ///< the board's thickness (Board Setup), mm

    int  LayerIndex( const std::string& aName ) const;
    /// The pad's copper on a layer as rings (cached); empty when the pad is not on it.
    const RINGS& PadRings( int aPad, int aLayer ) const;

    mutable std::map<std::pair<int, int>, RINGS> padRingCache;
};

/// Read everything the analyses need off the board.  Call on the thread that owns the board.
std::unique_ptr<PHYSICS> ReadBoard( const BOARD* aBoard );

// ---- shared numerics

constexpr int S = 3;   ///< samples per cell side when copper is rasterised

struct GRID
{
    double x0 = 0, y0 = 0, h = 1;
    int    nx = 0, ny = 0;
};

/// Mark the sub-cells (S x S per cell) a set of rings covers, even-odd within the set, OR-ed into aBits.
void RasterRings( const RINGS& aRings, const GRID& aGrid, std::vector<uint8_t>& aBits );

bool InRings( const RINGS& aRings, double x, double y );

/// A circle as a ring, chord error aErr.
RING Circle( double cx, double cy, double r, double aErr );
/// A track piece with round ends as a ring.
RING Stadium( double x1, double y1, double x2, double y2, double w );

/// Conjugate gradients with a symmetric Gauss-Seidel preconditioner on a CSR matrix (rows sorted by column).
struct PCG_RESULT
{
    int    iterations = 0;
    double residual = 0;
};

PCG_RESULT Pcg( const std::vector<int>& rs, const std::vector<int>& ci, const std::vector<double>& cv,
                const std::vector<double>& diag, const std::vector<double>& b, std::vector<double>& x );

/// Copper's resistivity at a temperature, ohm m.
double RhoCu( double aTempC );
/// IPC-2221's current for a conductor of cross-section aMm2 and a temperature rise.
double Ipc2221Amps( double aMm2, double aRise, bool aInner );

/// Blue through green and yellow to red, for u in 0..1.
void Ramp( double u, unsigned char& r, unsigned char& g, unsigned char& b );

/// A finding of an analysis: "error", "warning" or "note".
struct FINDING
{
    FINDING() = default;
    FINDING( std::string aRule, std::string aLevel, std::string aText, std::string aLayer = std::string() ) :
            rule( std::move( aRule ) ), level( std::move( aLevel ) ), text( std::move( aText ) ), layer( std::move( aLayer ) )
    {
    }

    std::string rule, level, text, layer;
    bool        hasAt = false;
    PT          at;
};

/// A map of one copper layer: a value per cell (NaN where there is nothing), for the overlay and the picture.
struct LAYER_MAP
{
    std::string        layer;
    double             x0 = 0, y0 = 0, h = 1;
    int                nx = 0, ny = 0;
    std::vector<float> v;
};

} // namespace ANALYSIS

#endif
