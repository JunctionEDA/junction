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
#include <geometry/shape_arc.h>

BOOST_AUTO_TEST_CASE( LargeRadiusArcCandidatesStayOnQuerySegment )
{
    SHAPE_ARC arc( VECTOR2I( -1000000, 0 ), VECTOR2I( 0, 1 ),
                   VECTOR2I( 1000000, 0 ), 400001 );
    SEG segment( VECTOR2I( -1000000, 1800000 ), VECTOR2I( 1000000, 1800000 ) );
    BOOST_CHECK( !arc.Collide( segment, 100000 ) );
    BOOST_CHECK( arc.Collide( segment, 2000000 ) );
    BOOST_CHECK( arc.Collide( SEG( VECTOR2I( -1000000, 0 ),
                                  VECTOR2I( 1000000, 0 ) ), 1 ) );
}
