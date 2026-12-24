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
#include <geometry/shape_poly_set.h>

BOOST_AUTO_TEST_CASE( LargeSimplePolygonsDoNotAcquireSelfIntersections )
{
    const VECTOR2I outlines[][4] = {
        { { -2000000000, -2001000000 }, { -2001000000, -2000000000 },
          { 2000000000, 2001000000 }, { 2001000000, 2000000000 } },
        { { 2001000000, 2000000000 }, { 2000000000, 2001000000 },
          { -2001000000, -2000000000 }, { -2000000000, -2001000000 } },
        { { -2000000000, 2001000000 }, { -2001000000, 2000000000 },
          { 2000000000, -2001000000 }, { 2001000000, -2000000000 } },
        { { 2001000000, -2000000000 }, { 2000000000, -2001000000 },
          { -2001000000, 2000000000 }, { -2000000000, 2001000000 } },
        { { -2000000000, 0 }, { 2000000000, 0 }, { 2000000000, 1000 }, { -2000000000, 1000 } },
        { { -2000000000, 1000 }, { 2000000000, 1000 }, { 2000000000, 0 }, { -2000000000, 0 } },
        { { 0, -2000000000 }, { 1000, -2000000000 }, { 1000, 2000000000 }, { 0, 2000000000 } },
        { { 0, 2000000000 }, { 1000, 2000000000 }, { 1000, -2000000000 }, { 0, -2000000000 } },
        { { -2000000000, -2000000000 }, { 2000000000, -2000000000 },
          { 2000000000, 2000000000 }, { -2000000000, 2000000000 } },
        { { -2000000000, 2000000000 }, { 2000000000, 2000000000 },
          { 2000000000, -2000000000 }, { -2000000000, -2000000000 } },
        { { -2147483637, -2147483637 }, { 2147483637, -2147483637 },
          { 2147483637, 2147483637 }, { -2147483637, 2147483637 } },
        { { -2147483637, 2147483637 }, { 2147483637, 2147483637 },
          { 2147483637, -2147483637 }, { -2147483637, -2147483637 } },
    };
    for( const auto& points : outlines )
    {
        SHAPE_POLY_SET polygon;
        polygon.NewOutline();
        for( const VECTOR2I& point : points )
            polygon.Append( point );
        BOOST_CHECK( !polygon.IsSelfIntersecting() );
    }
    SEG longEdge( VECTOR2I( -2000000000, 0 ), VECTOR2I( 2000000000, 0 ) );
    BOOST_CHECK_EQUAL( longEdge.SquaredDistance( VECTOR2I( 0, 1000 ) ), 1000000 );
    BOOST_CHECK( !longEdge.Collide( SEG( VECTOR2I( -2000000000, 1000 ),
                                       VECTOR2I( 2000000000, 1000 ) ), 1 ) );
}
