/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 2
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include <boost/test/unit_test.hpp>
#include <geometry/shape_line_chain.h>

BOOST_AUTO_TEST_CASE( PointInsideDoesNotWrapCoordinateDifferences )
{
    SHAPE_LINE_CHAIN polygon;
    polygon.Append( 1000000000, 500000000 );
    polygon.Append( -500000000, 1000000000 );
    polygon.Append( -1000000000, -500000000 );
    polygon.Append( 500000000, -1000000000 );
    polygon.SetClosed( true );
    for( bool cached : { false, true } )
    {
        BOOST_CHECK( !polygon.PointInside( VECTOR2I( 1997094565, -349470820 ), 0, cached ) );
        BOOST_CHECK( polygon.PointInside( VECTOR2I( 178553031, -70559240 ), 0, cached ) );
        BOOST_CHECK( !polygon.SHAPE_LINE_CHAIN_BASE::PointInside(
                VECTOR2I( 1997094565, -349470820 ), 0, cached ) );
        BOOST_CHECK( polygon.SHAPE_LINE_CHAIN_BASE::PointInside(
                VECTOR2I( 178553031, -70559240 ), 0, cached ) );
    }
}
