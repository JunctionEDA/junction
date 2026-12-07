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
 * @file rule_sets.h
 * Design Rule Sets (Inspect > Design Rule Sets...): the project's custom rules (.kicad_dru) grouped into named sets,
 * one per interface or manufacturer, each of which can be checked on its own or switched off.  Line for line from
 * the web editor's tools/pcb-tools/rule-sets.ts, so both editors read and write the file the same way.
 *
 * A set is a marked block of the rules file, so stock KiCad reads the file unchanged:
 *   # --- Junction rule set: begin USB ---
 *   (rule "USB: pair gap" ...)
 *   # --- Junction rule set: end USB ---
 * A switched-off set keeps its rules commented out with "#~ " (KiCad skips comment lines), so DRC skips it too.  The
 * blocks Junction's other dialogs write (Constraint Manager, Clearance Matrix, Fab Capabilities) are sets of their
 * own that can be checked but are edited in those dialogs.  Rules outside every block form the "Custom rules" set.
 */

#ifndef RULE_SETS_H
#define RULE_SETS_H

#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

namespace ANALYSIS
{

extern const char* const CUSTOM_RULE_SET;   ///< "Custom rules"

struct RULE_SET
{
    std::string              name;
    std::string              kind;   ///< custom, set, constraint_manager, clearance_matrix or fab
    bool                     enabled = true;
    std::vector<std::string> rules;
    std::string              body;   ///< the block text between its markers (all of it for "custom")
};

struct RULE_CHUNK
{
    std::string                text;
    size_t                     start = 0, end = 0;
    std::optional<std::string> rule;
};

/// A rule set edit the person asked for that cannot be done, with a sentence for them.
class RULE_SET_ERROR : public std::runtime_error
{
public:
    explicit RULE_SET_ERROR( const std::string& aWhat ) : std::runtime_error( aWhat ) {}
};

struct RULE_SET_EDIT
{
    std::string                             set;
    bool                                    create = false;
    std::optional<std::vector<std::string>> rules;
    std::optional<std::string>              rename;
    std::optional<bool>                     enabled;
    bool                                    remove = false;
    bool                                    dropRules = false;
};

/// The top-level rules of a rules text (comments and strings skipped), each with its name.
std::vector<RULE_CHUNK> RuleChunks( const std::string& aText );

/// The sets of a rules file, in file order, "Custom rules" first.
std::vector<RULE_SET> RuleSets( const std::string& aText );

/// The rules text holding only the named sets (a switched-off set's rules included as if on).
std::string RuleSetText( const std::string& aText, const std::vector<std::string>& aNames );

/// The rules file after a set edit; throws RULE_SET_ERROR for a bad request.
std::string EditRuleSets( const std::string& aText, const RULE_SET_EDIT& aEdit );

/// The name of the rule a DRC message names ("... (rule 'USB: pair gap' ...)"), or nothing.
std::optional<std::string> RuleOfMessage( const std::string& aText );

} // namespace ANALYSIS

#endif
