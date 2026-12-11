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

BOOST_AUTO_TEST_CASE( FullCircleArcPolygonContainsTheWholeRing )
{
    for( ERROR_LOC error : { ERROR_INSIDE, ERROR_OUTSIDE } )
    {
        SHAPE_POLY_SET polygon;
        TransformArcToPolygon( polygon, VECTOR2I( 1000001, 0 ), VECTOR2I( -1000001, 0 ),
                                VECTOR2I( 1000001, 0 ), 400001, 100, error );
        BOOST_CHECK( !polygon.Contains( VECTOR2I( 0, 0 ) ) );
        BOOST_CHECK( polygon.Contains( VECTOR2I( 1000001, 0 ) ) );
        BOOST_CHECK( polygon.Contains( VECTOR2I( -1000001, 0 ) ) );
        BOOST_CHECK( polygon.Contains( VECTOR2I( 0, 1000001 ) ) );
        BOOST_CHECK( polygon.Contains( VECTOR2I( 0, -1000001 ) ) );
        BOOST_CHECK( !polygon.Contains( VECTOR2I( 1300000, 0 ) ) );
    }
    SHAPE_POLY_SET zeroWidth;
    TransformArcToPolygon( zeroWidth, VECTOR2I( 1000001, 0 ), VECTOR2I( -1000001, 0 ),
                            VECTOR2I( 1000001, 0 ), 0, 100, ERROR_OUTSIDE );
    BOOST_CHECK( zeroWidth.IsEmpty() );

}
