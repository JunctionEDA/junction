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
#include <geometry/rtree.h>
#include <set>
#include <climits>
#include <cstdint>

BOOST_AUTO_TEST_CASE( IntegralRTreeVolumesPreserveEveryInsertedItem )
{
    const int boxes[][4] = {
        { -964000964, 510000510, -946000946, 527000527 },
        { -240000240, 1586001586, -239000239, 1591001591 },
        { 1049001049, 1535001535, 1068001068, 1551001551 },
        { -1054001054, 1973001973, -1036001036, 1976001976 },
        { -1137001137, -150000150, -1134001134, -139000139 },
        { 301000301, 607000607, 308000308, 617000617 },
        { 569000569, 1255001255, 587000587, 1264001264 },
        { 1931001931, -1504001504, 1943001943, -1504001504 },
        { -1364001364, -477000477, -1361001361, -461000461 },
        { 1934001934, -1827001827, 1940001940, -1813001813 },
        { -1766001766, -1408001408, -1762001762, -1401001401 },
        { -1910001910, -878000878, -1893001893, -870000870 },
        { -1745001745, 1958001958, -1727001727, 1976001976 },
        { 478000478, 1048001048, 491000491, 1062001062 },
        { 8000008, -384000384, 21000021, -370000370 },
        { -535000535, -599000599, -531000531, -595000595 },
        { -353000353, 944000944, -352000352, 953000953 },
    };
    RTree<intptr_t, int, 2, int64_t> tree;
    for( size_t i = 0; i < std::size( boxes ); ++i )
        tree.Insert( boxes[i], boxes[i] + 2, static_cast<intptr_t>( i ) );

    const int lo[] = { INT_MIN, INT_MIN };
    const int hi[] = { INT_MAX, INT_MAX };
    std::set<intptr_t> found;
    auto visit = [&]( const intptr_t& id ) { found.insert( id ); return true; };
    BOOST_CHECK_EQUAL( tree.Search( lo, hi, visit ), std::size( boxes ) );
    BOOST_CHECK_EQUAL( found.size(), std::size( boxes ) );
    for( size_t i = 0; i < std::size( boxes ); ++i )
        BOOST_CHECK_EQUAL( found.count( static_cast<intptr_t>( i ) ), 1u );

    tree.Remove( boxes[0], boxes[0] + 2, 0 );
    found.clear();
    tree.Search( lo, hi, visit );
    BOOST_CHECK_EQUAL( found.size(), std::size( boxes ) - 1 );
    BOOST_CHECK_EQUAL( found.count( 0 ), 0u );
}
