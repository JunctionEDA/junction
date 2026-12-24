/*
 * This program source code file is part of Junction, based on KiCad.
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
 * with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include <boost/test/unit_test.hpp>

#include <io/kicad/kicad_io_utils.h>

using KICAD_FORMAT::FILE_FORMAT_DOMAIN;
using KICAD_FORMAT::MinimumFileFormatVersion;

BOOST_AUTO_TEST_SUITE( FormatVersionKeeper )

// A token that is old on its own raises the version only inside the parent it is new in
BOOST_AUTO_TEST_CASE( NestedTokens )
{
    const std::string arcEnding = "(arc (start 0 0) (mid 1 1) (end 2 0) (end_shape arrow))";
    BOOST_CHECK_LT( MinimumFileFormatVersion( arcEnding, FILE_FORMAT_DOMAIN::SCHEMATIC ).m_version, 20261130 );

    const std::string ellipseEnding = "(ellipse_arc (center 0 0) (start_shape arrow (length 1)))";
    BOOST_CHECK_EQUAL( MinimumFileFormatVersion( ellipseEnding, FILE_FORMAT_DOMAIN::SCHEMATIC ).m_version, 20261130 );
    BOOST_CHECK_EQUAL( MinimumFileFormatVersion( ellipseEnding, FILE_FORMAT_DOMAIN::SYMBOL_LIB ).m_version, 20261130 );

    // Closed lists are left behind: an ending after the elliptical arc belongs to its sibling
    const std::string sibling = "(ellipse_arc (center 0 0)) (arc (end_shape arrow))";
    BOOST_CHECK_LT( MinimumFileFormatVersion( sibling, FILE_FORMAT_DOMAIN::SCHEMATIC ).m_version, 20261130 );

    // A quoted ")" does not close a list
    const std::string quoted = "(ellipse_arc (name \")\") (end_shape arrow))";
    BOOST_CHECK_EQUAL( MinimumFileFormatVersion( quoted, FILE_FORMAT_DOMAIN::SCHEMATIC ).m_version, 20261130 );

    const std::string ruleArea = "(rule_area (instances (project \"p\" (path \"/a\" (variant (name \"v\") (dnp yes))))))";
    BOOST_CHECK_GE( MinimumFileFormatVersion( ruleArea, FILE_FORMAT_DOMAIN::SCHEMATIC ).m_version, 20261113 );

    const std::string symbolInstances = "(symbol (instances (project \"p\" (path \"/a\" (reference \"R1\")))))";
    BOOST_CHECK_LT( MinimumFileFormatVersion( symbolInstances, FILE_FORMAT_DOMAIN::SCHEMATIC ).m_version, 20261113 );

    const std::string pinDisplay = "(pin passive line (number \"1\") (number_display first_and_count))";
    BOOST_CHECK_EQUAL( MinimumFileFormatVersion( pinDisplay, FILE_FORMAT_DOMAIN::SYMBOL_LIB ).m_version, 20261123 );
}

BOOST_AUTO_TEST_SUITE_END()
