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

#ifndef AR_ROUTER_UTIL_H
#define AR_ROUTER_UTIL_H

// Small helpers the pieces of the Router share.

#include <algorithm>
#include <string>
#include <vector>

#include "../bga_fanout.h"   // JsNumber
#include "../si_common.h"    // Rx
#include "ar_js.h"
#include "ar_names.h"

namespace ANALYSIS
{
namespace AR
{

inline bool has( const std::vector<int>& v, int x )
{
    return std::find( v.begin(), v.end(), x ) != v.end();
}

inline std::string key3( const Pt& p )
{
    return jsToFixed( p[0], 3 ) + "," + jsToFixed( p[1], 3 );
}

inline std::string key3( double x, double y )
{
    return jsToFixed( x, 3 ) + "," + jsToFixed( y, 3 );
}

/// r.replace(/\.[^.]*$/, ""): a pad's name without its number.
inline std::string partOfName( const std::string& r )
{
    const size_t dot = r.rfind( '.' );
    return dot == std::string::npos ? r : r.substr( 0, dot );
}

/// Array.prototype.slice.
template <typename T>
std::vector<T> jsSlice( const std::vector<T>& v, long from, long to = 1L << 40 )
{
    const long n = (long) v.size();
    long       a = from < 0 ? std::max( 0L, n + from ) : std::min( from, n );
    long       b = to < 0 ? std::max( 0L, n + to ) : std::min( to, n );

    if( b <= a )
        return {};

    return std::vector<T>( v.begin() + a, v.begin() + b );
}

inline std::string num( double v )
{
    return JsNumber( v );
}

} // namespace AR
} // namespace ANALYSIS

#endif
