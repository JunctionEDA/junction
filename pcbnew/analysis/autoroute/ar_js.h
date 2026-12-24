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

// The autorouter is the web editor's router (server/web/domains/pcb/router/*.ts) line for line, and its answers must
// be the same to the last digit.  These are the few places where JavaScript's arithmetic and containers differ from
// C++'s: Math.hypot (V8 sums scaled squares with Kahan's compensation, glibc rounds correctly), Math.round (half
// up), Number.toFixed, and Map / Set (which iterate in insertion order).

#ifndef AR_JS_H
#define AR_JS_H

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <iterator>
#include <limits>
#include <list>
#include <string>
#include <unordered_map>
#include <vector>

namespace ANALYSIS
{
namespace AR
{

constexpr double INF = std::numeric_limits<double>::infinity();

/// Math.hypot(a, b) as V8 computes it (builtins/math.tq): the squares scaled by the larger, summed with compensation.
inline double jsHypot( double a, double b )
{
    a = std::fabs( a );
    b = std::fabs( b );

    if( std::isinf( a ) || std::isinf( b ) )
        return INF;

    if( std::isnan( a ) || std::isnan( b ) )
        return std::numeric_limits<double>::quiet_NaN();

    double mx = a > b ? a : b;

    if( mx == 0 )
        return 0;

    double sum = 0, comp = 0;

    for( double v : { a, b } )
    {
        double n = v / mx;
        double summand = n * n - comp;
        double prelim = sum + summand;
        comp = ( prelim - sum ) - summand;
        sum = prelim;
    }

    return std::sqrt( sum ) * mx;
}

/// Math.sin and the rest.  V8 computes these with its own fdlibm port, which differs from the C library's in the last
/// bit for a few arguments in a hundred; every call of the router goes through these names so one place decides.
inline double jsSin( double v ) { return std::sin( v ); }
inline double jsCos( double v ) { return std::cos( v ); }
inline double jsTan( double v ) { return std::tan( v ); }
inline double jsAtan2( double y, double x ) { return std::atan2( y, x ); }
inline double jsAcos( double v ) { return std::acos( v ); }
inline double jsAsin( double v ) { return std::asin( v ); }
inline double jsAtan( double v ) { return std::atan( v ); }
inline double jsExp( double v ) { return std::exp( v ); }
inline double jsLog( double v ) { return std::log( v ); }
inline double jsLog10( double v ) { return std::log10( v ); }
inline double jsPow( double a, double b ) { return std::pow( a, b ); }
inline double jsCosh( double v ) { return std::cosh( v ); }
inline double jsSinh( double v ) { return std::sinh( v ); }
inline double jsTanh( double v ) { return std::tanh( v ); }

/// Math.round: the nearest integer, halves up.
inline double jsRound( double v )
{
    if( std::isnan( v ) || std::isinf( v ) )
        return v;

    double f = std::floor( v );
    return v - f >= 0.5 ? f + 1 : f;
}

inline double jsSign( double v )
{
    return v > 0 ? 1 : v < 0 ? -1 : v;
}

/// Number.prototype.toFixed: the exact decimal value rounded half away from zero (printf rounds exact halves to
/// even: 0.0625 gives "0.062" there and "0.063" in JavaScript).
inline std::string jsToFixed( double v, int n )
{
    if( std::isnan( v ) )
        return "NaN";

    if( std::isinf( v ) )
        return v < 0 ? "-Infinity" : "Infinity";

    const bool neg = v < 0;
    char       buf[512];
    std::snprintf( buf, sizeof( buf ), "%.*f", n + 60, std::fabs( v ) );
    std::string s( buf );
    const size_t dot = s.find( '.' );
    const size_t cut = dot + 1 + n;           // the first digit dropped
    const bool   up = s[cut] >= '5';
    s.resize( n ? cut : dot );

    if( up )
    {
        int i = (int) s.size() - 1;

        for( ; i >= 0; i-- )
        {
            if( s[i] == '.' )
                continue;

            if( s[i] == '9' )
            {
                s[i] = '0';
            }
            else
            {
                s[i]++;
                break;
            }
        }

        if( i < 0 )
            s.insert( s.begin(), '1' );
    }

    return neg ? "-" + s : s;
}

/// +(v).toFixed(n)
inline double jsFixed( double v, int n )
{
    return std::strtod( jsToFixed( v, n ).c_str(), nullptr );
}

/// route.ts r6: six decimals, and never -0.
inline double r6( double v )
{
    double x = jsFixed( v, 6 );
    return x == 0 ? 0 : x;
}

/// JavaScript's % on numbers.
inline double jsMod( double a, double b )
{
    return std::fmod( a, b );
}

/// A JavaScript Map: iterates in insertion order; a key set again keeps its place; a deleted key set again goes last.
template <typename K, typename V, typename H = std::hash<K>>
class JsMap
{
public:
    using Entry = std::pair<K, V>;
    using List = std::list<Entry>;
    using iterator = typename List::iterator;
    using const_iterator = typename List::const_iterator;

    JsMap() = default;

    JsMap( const JsMap& o ) : m_list( o.m_list ) { reindex(); }

    JsMap& operator=( const JsMap& o )
    {
        if( this != &o )
        {
            m_list = o.m_list;
            reindex();
        }

        return *this;
    }

    JsMap( JsMap&& ) = default;
    JsMap& operator=( JsMap&& ) = default;

    bool has( const K& k ) const { return m_index.count( k ) != 0; }

    V* get( const K& k )
    {
        auto it = m_index.find( k );
        return it == m_index.end() ? nullptr : &it->second->second;
    }

    const V* get( const K& k ) const
    {
        auto it = m_index.find( k );
        return it == m_index.end() ? nullptr : &it->second->second;
    }

    /// The value, or aDefault when the key is not there.
    V value( const K& k, const V& aDefault = V() ) const
    {
        auto it = m_index.find( k );
        return it == m_index.end() ? aDefault : it->second->second;
    }

    V& set( const K& k, V v )
    {
        auto it = m_index.find( k );

        if( it != m_index.end() )
        {
            it->second->second = std::move( v );
            return it->second->second;
        }

        m_list.emplace_back( k, std::move( v ) );
        m_index[k] = std::prev( m_list.end() );
        return m_list.back().second;
    }

    /// map.get(k) || map.set(k, V()): the entry, made when missing.
    V& at( const K& k )
    {
        auto it = m_index.find( k );

        if( it != m_index.end() )
            return it->second->second;

        m_list.emplace_back( k, V() );
        m_index[k] = std::prev( m_list.end() );
        return m_list.back().second;
    }

    bool erase( const K& k )
    {
        auto it = m_index.find( k );

        if( it == m_index.end() )
            return false;

        m_list.erase( it->second );
        m_index.erase( it );
        return true;
    }

    void clear()
    {
        m_list.clear();
        m_index.clear();
    }

    size_t size() const { return m_list.size(); }
    bool   empty() const { return m_list.empty(); }

    iterator       begin() { return m_list.begin(); }
    iterator       end() { return m_list.end(); }
    const_iterator begin() const { return m_list.begin(); }
    const_iterator end() const { return m_list.end(); }

private:
    void reindex()
    {
        m_index.clear();

        for( auto it = m_list.begin(); it != m_list.end(); ++it )
            m_index[it->first] = it;
    }

    List                              m_list;
    std::unordered_map<K, iterator, H> m_index;
};

/// A JavaScript Set, in insertion order.
template <typename K, typename H = std::hash<K>>
class JsSet
{
public:
    using List = std::list<K>;
    using iterator = typename List::iterator;
    using const_iterator = typename List::const_iterator;

    JsSet() = default;

    JsSet( const JsSet& o ) : m_list( o.m_list ) { reindex(); }

    template <typename It>
    JsSet( It a, It b )
    {
        for( ; a != b; ++a )
            add( *a );
    }

    JsSet& operator=( const JsSet& o )
    {
        if( this != &o )
        {
            m_list = o.m_list;
            reindex();
        }

        return *this;
    }

    JsSet( JsSet&& ) = default;
    JsSet& operator=( JsSet&& ) = default;

    bool has( const K& k ) const { return m_index.count( k ) != 0; }

    void add( const K& k )
    {
        if( m_index.count( k ) )
            return;

        m_list.push_back( k );
        m_index[k] = std::prev( m_list.end() );
    }

    bool erase( const K& k )
    {
        auto it = m_index.find( k );

        if( it == m_index.end() )
            return false;

        m_list.erase( it->second );
        m_index.erase( it );
        return true;
    }

    void clear()
    {
        m_list.clear();
        m_index.clear();
    }

    size_t size() const { return m_list.size(); }
    bool   empty() const { return m_list.empty(); }

    iterator       begin() { return m_list.begin(); }
    iterator       end() { return m_list.end(); }
    const_iterator begin() const { return m_list.begin(); }
    const_iterator end() const { return m_list.end(); }

    std::vector<K> values() const { return std::vector<K>( m_list.begin(), m_list.end() ); }

private:
    void reindex()
    {
        m_index.clear();

        for( auto it = m_list.begin(); it != m_list.end(); ++it )
            m_index[*it] = it;
    }

    List                               m_list;
    std::unordered_map<K, iterator, H> m_index;
};

/// V8's Array.prototype.sort (third_party/v8/builtins/array-sort.tq: TimSort with binary insertion runs and galloping
/// merges), step for step, so that a comparator that is not a strict weak order (one key that only applies when both
/// sides have it) still puts the elements in the order Node does.  `aLess( x, y )` is `comparefn( x, y ) < 0`: V8 only
/// ever asks whether an answer is below zero (NaN counts as 0, and NaN < 0 is false too).
template <typename It, typename L>
void jsSort( It aBegin, It aEnd, L aLess )
{
    using T = typename std::iterator_traits<It>::value_type;
    const long n = (long) ( aEnd - aBegin );

    if( n < 2 )
        return;

    std::vector<T> w( std::make_move_iterator( aBegin ), std::make_move_iterator( aEnd ) );
    auto           lt = [&]( const T& x, const T& y ) { return (bool) aLess( x, y ); };   // order < 0
    long           minGallop = 7;
    const long     MIN_GALLOP_WINS = 7;
    std::vector<std::pair<long, long>> runs;   // base, length

    // V8 Copy(): element by element, backwards when the ranges overlap that way
    auto copyRange = [&]( std::vector<T>& src, long sp, std::vector<T>& dst, long dp, long len )
    {
        if( &src == &dst && sp < dp )
        {
            for( long k = len - 1; k >= 0; k-- )
                dst[dp + k] = src[sp + k];
        }
        else
        {
            for( long k = 0; k < len; k++ )
                dst[dp + k] = src[sp + k];
        }
    };

    auto gallopLeft = [&]( std::vector<T>& arr, const T& key, long base, long length, long hint ) -> long
    {
        long lastOfs = 0, offset = 1;

        if( lt( arr[base + hint], key ) )
        {
            const long maxOfs = length - hint;

            while( offset < maxOfs )
            {
                if( !lt( arr[base + hint + offset], key ) )
                    break;

                lastOfs = offset;
                offset = ( offset << 1 ) + 1;

                if( offset <= 0 )
                    offset = maxOfs;
            }

            if( offset > maxOfs )
                offset = maxOfs;

            lastOfs += hint;
            offset += hint;
        }
        else
        {
            const long maxOfs = hint + 1;

            while( offset < maxOfs )
            {
                if( lt( arr[base + hint - offset], key ) )
                    break;

                lastOfs = offset;
                offset = ( offset << 1 ) + 1;

                if( offset <= 0 )
                    offset = maxOfs;
            }

            if( offset > maxOfs )
                offset = maxOfs;

            const long tmp = lastOfs;
            lastOfs = hint - offset;
            offset = hint - tmp;
        }

        lastOfs++;

        while( lastOfs < offset )
        {
            const long m = lastOfs + ( ( offset - lastOfs ) >> 1 );

            if( lt( arr[base + m], key ) )
                lastOfs = m + 1;
            else
                offset = m;
        }

        return offset;
    };

    auto gallopRight = [&]( std::vector<T>& arr, const T& key, long base, long length, long hint ) -> long
    {
        long lastOfs = 0, offset = 1;

        if( lt( key, arr[base + hint] ) )
        {
            const long maxOfs = hint + 1;

            while( offset < maxOfs )
            {
                if( !lt( key, arr[base + hint - offset] ) )
                    break;

                lastOfs = offset;
                offset = ( offset << 1 ) + 1;

                if( offset <= 0 )
                    offset = maxOfs;
            }

            if( offset > maxOfs )
                offset = maxOfs;

            const long tmp = lastOfs;
            lastOfs = hint - offset;
            offset = hint - tmp;
        }
        else
        {
            const long maxOfs = length - hint;

            while( offset < maxOfs )
            {
                if( lt( key, arr[base + hint + offset] ) )
                    break;

                lastOfs = offset;
                offset = ( offset << 1 ) + 1;

                if( offset <= 0 )
                    offset = maxOfs;
            }

            if( offset > maxOfs )
                offset = maxOfs;

            lastOfs += hint;
            offset += hint;
        }

        lastOfs++;

        while( lastOfs < offset )
        {
            const long m = lastOfs + ( ( offset - lastOfs ) >> 1 );

            if( lt( key, arr[base + m] ) )
                offset = m;
            else
                lastOfs = m + 1;
        }

        return offset;
    };

    auto mergeLow = [&]( long baseA, long lengthA, long baseB, long lengthB )
    {
        std::vector<T> tmp( w.begin() + baseA, w.begin() + baseA + lengthA );
        long           dest = baseA, cursorTemp = 0, cursorB = baseB;
        w[dest++] = w[cursorB++];

        enum { SUCCEED, COPY_B } how = SUCCEED;

        [&]()
        {
            if( --lengthB == 0 ) { how = SUCCEED; return; }
            if( lengthA == 1 ) { how = COPY_B; return; }

            while( true )
            {
                long nofWinsA = 0, nofWinsB = 0;

                while( true )
                {
                    if( lt( w[cursorB], tmp[cursorTemp] ) )
                    {
                        w[dest++] = w[cursorB++];
                        ++nofWinsB; --lengthB; nofWinsA = 0;
                        if( lengthB == 0 ) { how = SUCCEED; return; }
                        if( nofWinsB >= minGallop ) break;
                    }
                    else
                    {
                        w[dest++] = tmp[cursorTemp++];
                        ++nofWinsA; --lengthA; nofWinsB = 0;
                        if( lengthA == 1 ) { how = COPY_B; return; }
                        if( nofWinsA >= minGallop ) break;
                    }
                }

                ++minGallop;
                bool firstIteration = true;

                while( nofWinsA >= MIN_GALLOP_WINS || nofWinsB >= MIN_GALLOP_WINS || firstIteration )
                {
                    firstIteration = false;
                    minGallop = std::max( 1L, minGallop - 1 );
                    nofWinsA = gallopRight( tmp, w[cursorB], cursorTemp, lengthA, 0 );

                    if( nofWinsA > 0 )
                    {
                        copyRange( tmp, cursorTemp, w, dest, nofWinsA );
                        dest += nofWinsA; cursorTemp += nofWinsA; lengthA -= nofWinsA;
                        if( lengthA == 1 ) { how = COPY_B; return; }
                        if( lengthA == 0 ) { how = SUCCEED; return; }
                    }

                    w[dest++] = w[cursorB++];
                    if( --lengthB == 0 ) { how = SUCCEED; return; }
                    nofWinsB = gallopLeft( w, tmp[cursorTemp], cursorB, lengthB, 0 );

                    if( nofWinsB > 0 )
                    {
                        copyRange( w, cursorB, w, dest, nofWinsB );
                        dest += nofWinsB; cursorB += nofWinsB; lengthB -= nofWinsB;
                        if( lengthB == 0 ) { how = SUCCEED; return; }
                    }

                    w[dest++] = tmp[cursorTemp++];
                    if( --lengthA == 1 ) { how = COPY_B; return; }
                }

                ++minGallop;
            }
        }();

        if( how == SUCCEED )
        {
            if( lengthA > 0 )
                copyRange( tmp, cursorTemp, w, dest, lengthA );
        }
        else
        {
            copyRange( w, cursorB, w, dest, lengthB );
            w[dest + lengthB] = tmp[cursorTemp];
        }
    };

    auto mergeHigh = [&]( long baseA, long lengthA, long baseB, long lengthB )
    {
        std::vector<T> tmp( w.begin() + baseB, w.begin() + baseB + lengthB );
        long           dest = baseB + lengthB - 1, cursorTemp = lengthB - 1, cursorA = baseA + lengthA - 1;
        w[dest--] = w[cursorA--];

        enum { SUCCEED, COPY_A } how = SUCCEED;

        [&]()
        {
            if( --lengthA == 0 ) { how = SUCCEED; return; }
            if( lengthB == 1 ) { how = COPY_A; return; }

            while( true )
            {
                long nofWinsA = 0, nofWinsB = 0;

                while( true )
                {
                    if( lt( tmp[cursorTemp], w[cursorA] ) )
                    {
                        w[dest--] = w[cursorA--];
                        ++nofWinsA; --lengthA; nofWinsB = 0;
                        if( lengthA == 0 ) { how = SUCCEED; return; }
                        if( nofWinsA >= minGallop ) break;
                    }
                    else
                    {
                        w[dest--] = tmp[cursorTemp--];
                        ++nofWinsB; --lengthB; nofWinsA = 0;
                        if( lengthB == 1 ) { how = COPY_A; return; }
                        if( nofWinsB >= minGallop ) break;
                    }
                }

                ++minGallop;
                bool firstIteration = true;

                while( nofWinsA >= MIN_GALLOP_WINS || nofWinsB >= MIN_GALLOP_WINS || firstIteration )
                {
                    firstIteration = false;
                    minGallop = std::max( 1L, minGallop - 1 );
                    long k = gallopRight( w, tmp[cursorTemp], baseA, lengthA, lengthA - 1 );
                    nofWinsA = lengthA - k;

                    if( nofWinsA > 0 )
                    {
                        dest -= nofWinsA; cursorA -= nofWinsA;
                        copyRange( w, cursorA + 1, w, dest + 1, nofWinsA );
                        lengthA -= nofWinsA;
                        if( lengthA == 0 ) { how = SUCCEED; return; }
                    }

                    w[dest--] = tmp[cursorTemp--];
                    if( --lengthB == 1 ) { how = COPY_A; return; }
                    k = gallopLeft( tmp, w[cursorA], 0, lengthB, lengthB - 1 );
                    nofWinsB = lengthB - k;

                    if( nofWinsB > 0 )
                    {
                        dest -= nofWinsB; cursorTemp -= nofWinsB;
                        copyRange( tmp, cursorTemp + 1, w, dest + 1, nofWinsB );
                        lengthB -= nofWinsB;
                        if( lengthB == 1 ) { how = COPY_A; return; }
                        if( lengthB == 0 ) { how = SUCCEED; return; }
                    }

                    w[dest--] = w[cursorA--];
                    if( --lengthA == 0 ) { how = SUCCEED; return; }
                }

                ++minGallop;
            }
        }();

        if( how == SUCCEED )
        {
            if( lengthB > 0 )
                copyRange( tmp, 0, w, dest - ( lengthB - 1 ), lengthB );
        }
        else
        {
            dest -= lengthA; cursorA -= lengthA;
            copyRange( w, cursorA + 1, w, dest + 1, lengthA );
            w[dest] = tmp[cursorTemp];
        }
    };

    auto mergeAt = [&]( size_t i )
    {
        long baseA = runs[i].first, lengthA = runs[i].second, baseB = runs[i + 1].first, lengthB = runs[i + 1].second;
        runs[i].second = lengthA + lengthB;

        if( i + 3 == runs.size() )
            runs[i + 1] = runs[i + 2];

        runs.pop_back();
        const long k = gallopRight( w, w[baseB], baseA, lengthA, 0 );
        baseA += k;
        lengthA -= k;

        if( lengthA == 0 )
            return;

        lengthB = gallopLeft( w, w[baseA + lengthA - 1], baseB, lengthB, lengthB - 1 );

        if( lengthB == 0 )
            return;

        if( lengthA <= lengthB )
            mergeLow( baseA, lengthA, baseB, lengthB );
        else
            mergeHigh( baseA, lengthA, baseB, lengthB );
    };

    auto len = [&]( long i ) { return runs[i].second; };
    auto established = [&]( long i ) { return i < 2 || len( i - 2 ) > len( i - 1 ) + len( i ); };

    long remaining = n, low = 0, minRun = 0;

    {
        long m = n, r = 0;

        while( m >= 64 )
        {
            r |= m & 1;
            m >>= 1;
        }

        minRun = m + r;
    }

    while( remaining != 0 )
    {
        // CountAndMakeRun
        long runLength;
        const long high = low + remaining;

        if( low + 1 == high )
        {
            runLength = 1;
        }
        else
        {
            runLength = 2;
            const bool desc = lt( w[low + 1], w[low] );
            long       prev = low + 1;

            for( long idx = low + 2; idx < high; ++idx )
            {
                const bool less = lt( w[idx], w[prev] );

                if( desc ? !less : less )
                    break;

                prev = idx;
                ++runLength;
            }

            if( desc )
                std::reverse( w.begin() + low, w.begin() + low + runLength );
        }

        if( runLength < minRun )
        {
            const long forced = std::min( minRun, remaining );
            // BinaryInsertionSort( low, low + runLength, low + forced )
            for( long start = low + runLength; start < low + forced; ++start )
            {
                long left = low, right = start;
                T    pivot = w[start];

                while( left < right )
                {
                    const long mid = left + ( ( right - left ) >> 1 );

                    if( lt( pivot, w[mid] ) )
                        right = mid;
                    else
                        left = mid + 1;
                }

                for( long p = start; p > left; --p )
                    w[p] = w[p - 1];

                w[left] = pivot;
            }

            runLength = forced;
        }

        runs.push_back( { low, runLength } );

        // MergeCollapse
        while( runs.size() > 1 )
        {
            long k = (long) runs.size() - 2;

            if( !established( k + 1 ) || !established( k ) )
            {
                if( len( k - 1 ) < len( k + 1 ) )
                    --k;

                mergeAt( k );
            }
            else if( len( k ) <= len( k + 1 ) )
            {
                mergeAt( k );
            }
            else
            {
                break;
            }
        }

        low += runLength;
        remaining -= runLength;
    }

    // MergeForceCollapse
    while( runs.size() > 1 )
    {
        long k = (long) runs.size() - 2;

        if( k > 0 && len( k - 1 ) < len( k + 1 ) )
            --k;

        mergeAt( k );
    }

    std::move( w.begin(), w.end(), aBegin );
}

/// Array.prototype.sort with a comparator that answers a number.
template <typename T, typename F>
void jsSort( std::vector<T>& v, F cmp )
{
    jsSort( v.begin(), v.end(), [&]( const T& a, const T& b ) { return cmp( a, b ) < 0; } );
}

} // namespace AR
} // namespace ANALYSIS

#endif
