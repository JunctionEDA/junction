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
 * @file constraint_model.h
 * The Constraint Manager's model (Inspect > Constraint Manager...): every rule of the board in one place, the way
 * Cadence's Constraint Manager keeps them, over what KiCad already has.  Line for line from the web editor's
 * tools/pcb-tools/constraint-manager.ts, so both editors read and write the same rules file.
 *
 *  - Objects: net classes, net chains (KiCad's nets joined through series parts), differential pairs and single
 *    nets, each with track width (min / opt / max), clearance, via size, the pair's gap and uncoupled length, a
 *    length or delay window, a via count, a chain's longest stub, a pair's phase and a current to carry.
 *  - Match groups: nets, pairs and chains whose lengths or delays must agree within a tolerance, against the
 *    longest member, one named member, or a fixed value.
 *
 * Storage: one marked block at the end of the .kicad_dru with the model as one JSON comment line and the plain
 * KiCad rules made from it.  The checks no KiCad rule can say (a group with a chain, a named or fixed target, a
 * pair's phase when the pair is in a group, the current a copper must carry) are CmMarkers, which the desktop DRC
 * runs through its "Constraint Manager" test provider and the web DRC through cmMarkers.
 *
 * Measuring is KiCad's own: LENGTH_DELAY_CALCULATION and CHAIN_TOPOLOGY, as DRC_TEST_PROVIDER_MATCHED_LENGTH
 * measures a net and a chain.
 */

#ifndef CONSTRAINT_MODEL_H
#define CONSTRAINT_MODEL_H

#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;
class BOARD_CONNECTED_ITEM;

namespace ANALYSIS
{
namespace CM
{

extern const char* const BEGIN;   ///< the block's first line
extern const char* const END;     ///< and its last

/// A min / opt / max window; a missing bound is not constrained.
struct MOM
{
    std::optional<double> min, opt, max;
    bool Set() const { return min || opt || max; }
};

struct OBJECT
{
    std::string           kind;   ///< class, chain, pair or net
    std::string           name;   ///< a pair's is "base|P|N"
    std::optional<MOM>    width, gap, length;
    std::optional<double> clearance, viaDiameter, viaDrill, uncoupled, viaCount, stub, phase, current, tempRise;
    std::string           lengthUnit = "mm", phaseUnit = "mm";
};

struct MEMBER
{
    std::string kind;   ///< net, pair or chain
    std::string name;
};

struct GROUP
{
    std::string         name;
    std::vector<MEMBER> members;
    double              tolerance = 0;
    std::string         unit = "mm";
    std::string         targetKind;   ///< "" (the longest), longest, member or value
    std::string         targetName;
    double              targetValue = 0;
};

struct MODEL
{
    std::vector<OBJECT> objects;
    std::vector<GROUP>  groups;
};

// ---------------------------------------------------------------- the model and its rules (text only)

MODEL          ModelFromJson( const nlohmann::json& aJson );
nlohmann::json ModelToJson( const MODEL& aModel );   ///< the web's key order, so the files match byte for byte

/// The model a rules file's block holds (an empty model without one).
MODEL ReadModel( const std::string& aDru );
/// The rules file with the manager's block replaced (an empty model takes the block out).
std::string WithModel( const std::string& aDru, const MODEL& aModel );
/// The model without empty objects, empty groups or values a kind cannot take.
MODEL PruneModel( const MODEL& aModel );
bool  ObjectSet( const OBJECT& aObject );
/// The KiCad custom rules for the model.
std::string ModelRules( const MODEL& aModel );
bool        GroupIsNative( const MODEL& aModel, const GROUP& aGroup );
bool        PhaseIsNative( const MODEL& aModel, const OBJECT& aPair );

struct PAIR
{
    std::string base, P, N;
};
/// The pairs among a list of nets (both halves present), by base name.
std::vector<PAIR> BoardPairs( const std::vector<std::string>& aNets );
std::string       PairName( const PAIR& aPair );          ///< "base|P|N"
std::string       PairLabel( const std::string& aName );  ///< the base without a trailing "_"
PAIR              PairKey( const std::string& aName );

/// "" when v is within the window (or nothing is set), else why not.
std::string WindowCheck( double v, const std::optional<MOM>& aWindow, const std::string& aUnit = "mm" );
/// "1.2345 mm" or "12.34 ps", as the markers write them.
std::string FormatValue( double v, const std::string& aUnit );

double Ipc2221Amps( double aMm2, double aRise, bool aInner );
double Ipc2221Width( double aAmps, double aRise, double aThickMm, bool aInner );
extern const double VIA_PLATING_MM;

/// JavaScript's String(number) for the values the rules and the model hold.
std::string JsNum( double v );

// ---------------------------------------------------------------- measuring the board

struct ACTUAL
{
    double                   length = 0, delay = 0;   ///< mm, ps
    int                      vias = 0;
    bool                     routed = false;
    double                   phase = 0, phaseDelay = 0;
    std::string              status;   ///< a chain's topology: OK, NO_ITEMS, NO_TERMINAL_PADS, DISCONNECTED, CYCLE_DETECTED
    double                   maxStub = 0;
    std::vector<std::string> nets, terminals;
    std::vector<BOARD_CONNECTED_ITEM*> items;
};

struct ACTUALS
{
    std::vector<std::string>                names;   ///< every net with a name, sorted
    std::map<std::string, ACTUAL>           nets;    ///< the nets with copper
    std::vector<std::pair<PAIR, ACTUAL>>    pairs;
    std::vector<std::pair<std::string, ACTUAL>> chains;

    ACTUAL Net( const std::string& aName ) const;
};

/// The measured figures of the board's nets, pairs and chains (the Actual columns).
/// aOnly: measure only these nets and chains (and the nets of those chains); the rest are left out.
ACTUALS BoardActuals( BOARD* aBoard, const std::set<std::string>* aOnly = nullptr );

struct GROUP_ENTRY
{
    MEMBER      member;
    std::string label;
    double      value = 0, delta = 0;
    bool        ok = true;
    std::vector<BOARD_CONNECTED_ITEM*> items;
};

struct GROUP_STATUS
{
    bool                     native = true, ok = true;
    double                   target = 0;
    std::string              targetFrom;
    std::vector<GROUP_ENTRY> entries;
    std::vector<std::string> missing;
};

GROUP_STATUS GroupStatus( BOARD* aBoard, const ACTUALS& aActuals, const MODEL& aModel, const GROUP& aGroup );

/// A violation found by the checks KiCad's rules cannot say (DRC marker fields as the web's).
struct HIT
{
    std::string              code, severity, text, rule, layer;
    double                   x = 0, y = 0;
    std::vector<std::string> ids;
    std::string              net;   ///< for the per-row counts
};

/// The markers for the groups, phases and currents no KiCad rule covers.
std::vector<HIT> CmMarkers( BOARD* aBoard, const MODEL& aModel, const ACTUALS* aActuals = nullptr );
/// Tracks and vias too small for the current their net must carry (IPC-2221 at the stackup's copper).
std::vector<HIT> CurrentMarkers( BOARD* aBoard, const MODEL& aModel );
/// The object whose current applies to a net: the net, its pair, its chain, then its net class (the largest).
const OBJECT* CurrentFor( BOARD* aBoard, const MODEL& aModel, const std::string& aNet );

/// The "constraint_manager" analysis: { dru?, model?, actuals?, markers? } ->
/// { model, rules, dru, nets, pairs, chains, groups, markers }.
nlohmann::json ConstraintManagerJson( BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace CM
} // namespace ANALYSIS

#endif
