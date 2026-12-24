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
#include <geometry/shape_rect.h>
#include <geometry/shape_circle.h>

BOOST_AUTO_TEST_CASE( ContainedCircleHasZeroClearanceFromSolidRectangle )
{
    SHAPE_RECT rectangle( VECTOR2I( -1000000, -1000000 ), 2000000, 2000000 );
    SHAPE_CIRCLE inside( VECTOR2I( 0, 0 ), 100000 );
    int actual = -1;
    BOOST_REQUIRE( rectangle.Collide( &inside, 0, &actual ) );
    BOOST_CHECK_EQUAL( actual, 0 );
    SHAPE_CIRCLE outside( VECTOR2I( 1300000, 0 ), 100000 );
    BOOST_REQUIRE( rectangle.Collide( &outside, 300000, &actual ) );
    BOOST_CHECK_EQUAL( actual, 200000 );
}
