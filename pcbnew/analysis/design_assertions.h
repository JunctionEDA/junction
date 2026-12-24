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
 * @file design_assertions.h
 * Design assertions (kind "design_assertions"): unit tests for a board, after Quilter's physics checks.  A
 * requirement (Inspect > Requirements...) can carry one or more assertion lines; each line is a check the engine
 * measures on the board as it is and answers pass or fail with the number it measured:
 *
 *     length USB_DP USB_DN <= 50 mm          routed length of each net
 *     match DDR_DQ* within 0.5 mm            longest minus shortest of the nets
 *     impedance RF_OUT 50 ohm +-10%          every track's Z0 on the real stackup
 *     impedance USB_DP USB_DN diff 90 ohm +-10%
 *     decap U1 U2 within 2 mm                each supply pin has a capacitor to ground that close
 *     ir_drop +3V3 <= 3 % at 1.5 A           worst load's drop (also "<= 50 mV", "from U4")
 *     vias CLK <= 2                          vias on each net
 *     width VBUS >= 0.5 mm                   narrowest track of each net
 *     routed *                               no connection left open on those nets
 *     distance Y1 U1 <= 5 mm                 centre to centre
 *
 * Nets are names (with or without the leading "/"), globs (* and ?) or class:<net class>; parts are references or
 * globs.  Lines starting with # are notes.  Pure: reads the board, changes nothing.
 */

#ifndef DESIGN_ASSERTIONS_H
#define DESIGN_ASSERTIONS_H

#include <optional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

struct ASSERTION
{
    std::string              line;     ///< as written
    std::string              check;    ///< length, match, impedance, decap, ir_drop, vias, width, routed, distance
    std::vector<std::string> targets;  ///< nets or parts as written
    std::string              op;       ///< "<=", ">=", "<", ">", "within", "+-"
    double                   value = 0;
    double                   tol = 0;          ///< impedance: percent
    bool                     diff = false;     ///< impedance of a pair
    bool                     percent = false;  ///< ir_drop: value in % (else mV)
    std::optional<double>    amps;             ///< ir_drop: the total current
    std::vector<std::string> from;             ///< ir_drop: the source parts
};

/// One line of text as an assertion; aError is set (and nullopt answered) when it does not read.
std::optional<ASSERTION> ParseAssertion( const std::string& aLine, std::string& aError );

struct ASSERTION_RESULT
{
    ASSERTION                ass;
    bool                     pass = false;
    std::optional<double>    measured;     ///< the worst figure, in unit
    std::string              unit, limit;  ///< "mm", "<= 50 mm"
    std::string              detail;       ///< a sentence: which net, which pin
    std::vector<std::string> ids;          ///< the board items to show (KIIDs)
    std::optional<double>    x, y;         ///< where the worst is
    nlohmann::json           per = nlohmann::json::array();   ///< [{name, value, pass}] per net or pin (at most 60)
};

/// Run every line of every assertion; a line that does not read fails with the reason.
ASSERTION_RESULT RunAssertion( const BOARD* aBoard, const ASSERTION& aAssertion );

/// kind "design_assertions":
///   { assertions: [ {id, text} ] }  -> { results: [ {id, pass, lines: [...] } ], passed, failed }
///   { parse: "text" }                -> { lines: [ {line, check, ...} ], errors: [ {line, message} ] }
nlohmann::json DesignAssertionsJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// The text of one result line for a list ("PASS length USB_DP <= 50 mm: 41.2 mm").
std::string AssertionResultText( const ASSERTION_RESULT& aResult );

nlohmann::json AssertionResultJson( const ASSERTION_RESULT& aResult );

} // namespace ANALYSIS

#endif
