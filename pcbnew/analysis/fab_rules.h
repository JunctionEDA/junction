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
 * @file fab_rules.h
 * Inspect > Manufacturing Checks... and Inspect > Clearance Matrix...: what each fab can make on its standard process,
 * the design rules that hold a board to it, and the net class to net class clearances, as blocks of custom rules in
 * the board's .kicad_dru between marker comments.  Line for line from the web editor's
 * editor/pcbdialogs/fab-capabilities-model.ts and clearance-matrix-model.ts, so both write the same file.
 */

#ifndef FAB_RULES_H
#define FAB_RULES_H

#include <map>
#include <optional>
#include <string>
#include <vector>

namespace ANALYSIS
{

/// One fab process.  Lengths in mm; nullopt where the fab publishes no figure.
struct FAB_PROCESS
{
    std::string id, fab, name, url;
    double      track = 0, clearance = 0, viaDrill = 0, viaDiameter = 0;
    double      viaAnnular = 0;    ///< via annular ring (pad minus drill, halved)
    double      pthAnnular = 0;    ///< plated through-hole pad annular ring
    double      holeToHole = 0;
    std::optional<double> padHoleToHole, holeToCopper;
    double      edge = 0;
    std::optional<double> npthDrill;
    double      silkWidth = 0;
    std::optional<double> textHeight, silkToPad, maskWeb;
    std::string notes;

    /// A minimum by its field name ("track", "viaDrill", ...).
    std::optional<double> Field( const std::string& aField ) const;
};

const std::vector<FAB_PROCESS>& FabProcesses();
const FAB_PROCESS*              FabById( const std::string& aId );

/// The process that fits a board best: the fab named in aHint, by copper layer count.
const FAB_PROCESS& SuggestProcess( int aCopperLayers, const std::string& aHint = std::string() );

/// A Board Setup > Constraints minimum the fab sets: the .kicad_pro key, its label and the process field.
struct FAB_KEY
{
    std::string key, field, label;
};

const std::vector<FAB_KEY>& FabProjectKeys();

/// One value the fab sets, as the dialog lists it: the fab's figure, the board's now, and whether the board allows less.
struct CAP_ROW
{
    std::string           key, label;
    std::optional<double> value, current;
    bool                  tighter = false;
};

/// aRules: the board's minimums by .kicad_pro key (board.design_settings.rules), mm.
std::vector<CAP_ROW> CapRows( const FAB_PROCESS& aProc, const std::map<std::string, double>& aRules );

extern const char* const FAB_BLOCK_BEGIN;
extern const char* const FAB_BLOCK_END;

/// The custom rules for what the Constraints minimums cannot say; aPartSpacing > 0 adds the assembly spacing rule.
std::string FabRules( const FAB_PROCESS& aProc, double aPartSpacing = 0 );

/// The rules file with a marked block put in place of the last one (or added at the end); an empty block takes it out.
std::string WithManagedBlock( const std::string& aDru, const std::string& aBegin, const std::string& aEnd,
                              const std::string& aBlock );
/// The text between a block's markers, "" when there is none.
std::string ManagedBlock( const std::string& aDru, const std::string& aBegin, const std::string& aEnd );
std::string WithFabBlock( const std::string& aDru, const std::string& aBlock );
/// The fab named in the rules file's block, nullptr when none.
const FAB_PROCESS* AppliedFab( const std::string& aDru );

// ---- the clearance matrix

extern const char* const MATRIX_BEGIN;
extern const char* const MATRIX_END;

/// One cell: two net class names (in either order) and the clearance between them, mm.
struct MATRIX_CELL
{
    std::string a, b;
    double      mm = 0;
};

std::string              MatrixRules( const std::vector<MATRIX_CELL>& aCells );
std::vector<MATRIX_CELL> ReadMatrix( const std::string& aDru );
std::string              WithMatrix( const std::string& aDru, const std::vector<MATRIX_CELL>& aCells );

/// "0.1mm" as the web writes a length into a rule (at most 4 decimals).
std::string RuleMm( double aMm );

} // namespace ANALYSIS

#endif
