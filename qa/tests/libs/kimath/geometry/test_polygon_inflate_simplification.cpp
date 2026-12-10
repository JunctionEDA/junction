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

BOOST_AUTO_TEST_CASE( InflationUsesRequestedSimplification )
{
    SHAPE_LINE_CHAIN outline;
    outline.Append( 0, 0 );
    outline.Append( 100000, 0 );
    for( int x = 100000; x >= 0; x -= 100 )
        outline.Append( x, 10000 + ( ( x / 100 ) % 2 ) * 10 );
    outline.SetClosed( true );

    SHAPE_POLY_SET plain;
    plain.AddOutline( outline );
    SHAPE_POLY_SET simplified = plain;
    plain.Inflate( 1000, CORNER_STRATEGY::ROUND_ALL_CORNERS, 100, false );
    simplified.Inflate( 1000, CORNER_STRATEGY::ROUND_ALL_CORNERS, 100, true );
    BOOST_CHECK_LT( simplified.TotalVertices(), plain.TotalVertices() );
    BOOST_CHECK( simplified.Contains( VECTOR2I( 50000, 5000 ) ) );
    BOOST_CHECK_CLOSE( simplified.Area(), plain.Area(), 5.0 );

    outline.SetClosed( false );
    plain.OffsetLineChain( outline, 1000, CORNER_STRATEGY::ROUND_ALL_CORNERS, 100, false );
    simplified.OffsetLineChain( outline, 1000, CORNER_STRATEGY::ROUND_ALL_CORNERS, 100, true );
    BOOST_CHECK_LT( simplified.TotalVertices(), plain.TotalVertices() );
    BOOST_CHECK_CLOSE( simplified.Area(), plain.Area(), 5.0 );
}
