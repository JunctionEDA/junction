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
#include <convert_basic_shapes_to_polygon.h>
#include <geometry/shape_poly_set.h>

BOOST_AUTO_TEST_CASE( TinyTrapezoidOutsideApproximationKeepsAnOutline )
{
    const int cases[][4] = { { 17, 31, 15, 5 }, { 101, 103, 51, 33 } };
    for( const auto& shape : cases )
    {
        SHAPE_POLY_SET polygon;
        TransformTrapezoidToPolygon( polygon, VECTOR2I( 0, 0 ), VECTOR2I( shape[0], shape[1] ),
                                     ANGLE_0, shape[2], shape[3], 1, 3, ERROR_OUTSIDE );
        BOOST_REQUIRE_EQUAL( polygon.OutlineCount(), 1 );
        BOOST_CHECK_GE( polygon.Outline( 0 ).PointCount(), 3 );
        BOOST_CHECK( polygon.Contains( VECTOR2I( 0, 0 ) ) );
        BOOST_CHECK_GT( std::abs( polygon.Area() ), 0 );
        BOOST_CHECK( !polygon.IsSelfIntersecting() );
    }
}
