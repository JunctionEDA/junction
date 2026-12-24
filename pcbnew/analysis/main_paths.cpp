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

#include "main_paths.h"

#include <algorithm>
#include <cmath>
#include <deque>
#include <map>
#include <set>

#include <board.h>
#include <footprint.h>
#include <netclass.h>
#include <netinfo.h>
#include <pad.h>

#include "analysis_job.h"
#include "board_extras.h"
#include "board_physics.h"

using json = nlohmann::json;

namespace ANALYSIS
{

namespace
{

struct PIN
{
    std::string name;   ///< "U1.3"
    std::string ref;
    int         net = 0;
    double      x = 0, y = 0;
};


std::string lower( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return (char) std::tolower( c ); } );
    return s;
}


bool isGround( const std::string& aNet )
{
    std::string n = lower( aNet );

    if( !n.empty() && n[0] == '/' )
        n = n.substr( 1 );

    return n.rfind( "gnd", 0 ) == 0 || n.rfind( "agnd", 0 ) == 0 || n.rfind( "dgnd", 0 ) == 0 || n.rfind( "pgnd", 0 ) == 0
           || n.rfind( "vss", 0 ) == 0 || n.rfind( "earth", 0 ) == 0 || n.rfind( "chassis", 0 ) == 0;
}


struct DSU
{
    std::map<int, int> p;

    int find( int x )
    {
        auto it = p.find( x );

        if( it == p.end() )
        {
            p[x] = x;
            return x;
        }

        // Iterative: a long chain of joins on a big board recursed once per link.
        int root = x;

        while( true )
        {
            auto rt = p.find( root );

            if( rt == p.end() || rt->second == root )
                break;

            root = rt->second;
        }

        while( x != root )
        {
            int next = p[x];
            p[x] = root;
            x = next;
        }

        return root;
    }

    void join( int a, int b ) { p[find( a )] = find( b ); }
};


double r3( double v )
{
    return std::round( v * 1000 ) / 1000;
}

} // namespace


MAIN_PATH_RESULT MainPaths( const BOARD* aBoard, const MAIN_PATH_OPTIONS& aOptions )
{
    if( aOptions.mode != "main" && aOptions.mode != "power" )
        throw ANALYSIS_ERROR( "mode is main or power." );

    const bool          power = aOptions.mode == "power";
    MAIN_PATH_RESULT    res;
    std::set<std::string> onlyNets( aOptions.nets.begin(), aOptions.nets.end() );

    // a net's kind: supply (rails and ground) by its name or its net class
    std::map<int, std::string> netName;
    std::map<int, bool>        supply, ground;

    for( NETINFO_ITEM* ni : aBoard->GetNetInfo() )
    {
        if( !ni || ni->GetNetCode() <= 0 )
            continue;

        const std::string name = ni->GetNetname().ToStdString( wxConvUTF8 );
        std::string       cls;

        if( const NETCLASS* nc = ni->GetNetClass() )
            cls = lower( nc->GetName().ToStdString( wxConvUTF8 ) );

        netName[ni->GetNetCode()] = name;
        ground[ni->GetNetCode()] = isGround( name ) || cls.find( "gnd" ) != std::string::npos || cls.find( "ground" ) != std::string::npos;
        supply[ni->GetNetCode()] = ground[ni->GetNetCode()] || IsSupply( name ) || cls.find( "power" ) != std::string::npos
                                   || cls.find( "pwr" ) != std::string::npos || cls.find( "supply" ) != std::string::npos;
    }

    auto bare = [&]( int code )
    {
        const std::string& n = netName[code];
        return !n.empty() && n[0] == '/' ? n.substr( 1 ) : n;
    };
    auto wanted = [&]( int code )
    {
        if( onlyNets.empty() )
            return true;

        return onlyNets.count( netName[code] ) || onlyNets.count( bare( code ) );
    };

    // the parts: main devices and the small two-pad parts that fold away
    std::map<std::string, std::vector<PIN>> devicePins;
    std::map<std::string, std::pair<double, double>> centre;

    struct SMALL
    {
        std::string ref;
        int         a = 0, b = 0;
    };

    std::vector<SMALL> smalls;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        const std::string ref = fp->GetReference().ToStdString( wxConvUTF8 );
        std::vector<PIN>  pins;
        std::set<int>     nets;

        for( const PAD* pad : fp->Pads() )
        {
            if( pad->GetNetCode() <= 0 )
                continue;

            PIN p;
            p.ref = ref;
            p.name = ref + "." + pad->GetNumber().ToStdString( wxConvUTF8 );
            p.net = pad->GetNetCode();
            p.x = pad->GetPosition().x / 1e6;
            p.y = pad->GetPosition().y / 1e6;
            pins.push_back( p );
            nets.insert( p.net );
        }

        if( (int) pins.size() >= aOptions.minPads )
        {
            devicePins[ref] = pins;
            const VECTOR2I c = PartCentre( fp );
            centre[ref] = { c.x / 1e6, c.y / 1e6 };
            res.devices.push_back( ref );
        }
        else if( nets.size() == 2 )
        {
            smalls.push_back( { ref, *nets.begin(), *nets.rbegin() } );
            res.folded++;
        }
    }

    // the nets a small part joins in series: two signal nets (main), or two non-ground supply nets (power: a ferrite
    // or fuse from VBUS to +5V).  A capacitor to ground joins nothing.
    auto series = [&]( int a, int b )
    {
        if( power )
            return supply[a] && supply[b] && !ground[a] && !ground[b];

        return !supply[a] && !supply[b];
    };

    DSU                                                  dsu;
    std::map<int, std::vector<std::pair<int, std::string>>> bridges;   // net -> (other net, part)

    for( const SMALL& s : smalls )
    {
        if( !series( s.a, s.b ) )
            continue;

        dsu.join( s.a, s.b );
        bridges[s.a].push_back( { s.b, s.ref } );
        bridges[s.b].push_back( { s.a, s.ref } );
    }

    // the small parts a connection passes through, from one net to the other (breadth first, fewest parts)
    auto through = [&]( int from, int to )
    {
        std::vector<std::string> out;

        if( from == to )
            return out;

        std::map<int, std::pair<int, std::string>> prev;
        std::deque<int>                            q{ from };
        prev[from] = { from, "" };

        while( !q.empty() )
        {
            int n = q.front();
            q.pop_front();

            if( n == to )
                break;

            for( const auto& [m, part] : bridges[n] )
            {
                if( prev.count( m ) )
                    continue;

                prev[m] = { n, part };
                q.push_back( m );
            }
        }

        if( !prev.count( to ) )
            return out;

        for( int n = to; n != from; n = prev[n].first )
            out.push_back( prev[n].second );

        std::reverse( out.begin(), out.end() );
        return out;
    };

    // group the device pins by the joined net
    std::map<int, std::vector<PIN>> groups;

    for( const std::string& ref : res.devices )
    {
        for( const PIN& p : devicePins[ref] )
        {
            const bool keep = power ? supply[p.net] && !ground[p.net] : !supply[p.net];

            if( keep && wanted( p.net ) )
                groups[dsu.find( p.net )].push_back( p );
        }
    }

    std::map<std::pair<std::string, std::string>, MAIN_PATH_LINK> links;

    for( auto& [root, pins] : groups )
    {
        // power: one point per device (its pin on the rail nearest its centre)
        if( power )
        {
            std::map<std::string, PIN> one;

            for( const PIN& p : pins )
            {
                auto   it = one.find( p.ref );
                double d = std::hypot( p.x - centre[p.ref].first, p.y - centre[p.ref].second );

                if( it == one.end()
                    || d < std::hypot( it->second.x - centre[p.ref].first, it->second.y - centre[p.ref].second ) )
                    one[p.ref] = p;
            }

            pins.clear();

            for( auto& [r, p] : one )
                pins.push_back( p );

            MAIN_PATH_RESULT::RAIL rail;
            std::set<int>          railNets;

            for( const PIN& p : pins )
            {
                rail.devices.push_back( p.ref );
                railNets.insert( p.net );
            }

            for( int n : railNets )
                rail.net += ( rail.net.empty() ? "" : " / " ) + bare( n );

            for( const auto& [ref, all] : devicePins )
            {
                for( const PIN& p : all )
                    rail.pads += dsu.find( p.net ) == root ? 1 : 0;
            }

            res.rails.push_back( rail );
        }

        std::set<std::string> refs;

        for( const PIN& p : pins )
            refs.insert( p.ref );

        if( refs.size() < 2 )
            continue;

        // a minimum spanning tree over the pins (Prim): the shortest lines that join every device on the net, the
        // way the ratsnest joins pads; lines inside one device are dropped
        const size_t        n = pins.size();
        std::vector<bool>   in( n, false );
        std::vector<double> best( n, 1e300 );
        std::vector<int>    from( n, -1 );
        best[0] = 0;

        for( size_t k = 0; k < n; k++ )
        {
            int u = -1;

            for( size_t i = 0; i < n; i++ )
            {
                if( !in[i] && ( u < 0 || best[i] < best[u] ) )
                    u = (int) i;
            }

            in[u] = true;

            if( from[u] >= 0 && pins[from[u]].ref != pins[u].ref )
            {
                const PIN& a = pins[from[u]];
                const PIN& b = pins[u];

                MAIN_PATH_LINE line;
                line.fromPad = a.name;
                line.toPad = b.name;
                line.x1 = r3( a.x );
                line.y1 = r3( a.y );
                line.x2 = r3( b.x );
                line.y2 = r3( b.y );
                line.net = bare( a.net );
                line.through = through( a.net, b.net );
                res.lines.push_back( line );

                const bool                          ab = a.ref < b.ref;
                std::pair<std::string, std::string> key = ab ? std::make_pair( a.ref, b.ref ) : std::make_pair( b.ref, a.ref );
                MAIN_PATH_LINK&                     L = links[key];
                L.a = key.first;
                L.b = key.second;
                L.count++;

                if( std::find( L.nets.begin(), L.nets.end(), line.net ) == L.nets.end() )
                    L.nets.push_back( line.net );
            }

            for( size_t i = 0; i < n; i++ )
            {
                // pins of one device are free to join (they meet inside the part's own cluster)
                const double d = pins[i].ref == pins[u].ref ? 0 : std::hypot( pins[i].x - pins[u].x, pins[i].y - pins[u].y );

                if( !in[i] && d < best[i] )
                {
                    best[i] = d;
                    from[i] = u;
                }
            }
        }
    }

    for( auto& [key, L] : links )
    {
        L.ax = r3( centre[L.a].first );
        L.ay = r3( centre[L.a].second );
        L.bx = r3( centre[L.b].first );
        L.by = r3( centre[L.b].second );
        L.mm = r3( std::hypot( L.ax - L.bx, L.ay - L.by ) );
        L.far_ = aOptions.maxMm > 0 && L.mm > aOptions.maxMm;
        std::sort( L.nets.begin(), L.nets.end() );
        res.links.push_back( L );
    }

    std::stable_sort( res.links.begin(), res.links.end(),
                      []( const MAIN_PATH_LINK& x, const MAIN_PATH_LINK& y )
                      {
                          if( x.count != y.count )
                              return x.count > y.count;

                          return x.a != y.a ? x.a < y.a : x.b < y.b;
                      } );

    std::stable_sort( res.rails.begin(), res.rails.end(),
                      []( const MAIN_PATH_RESULT::RAIL& x, const MAIN_PATH_RESULT::RAIL& y )
                      {
                          return x.devices.size() != y.devices.size() ? x.devices.size() > y.devices.size() : x.net < y.net;
                      } );

    std::sort( res.devices.begin(), res.devices.end() );
    return res;
}


json MainPathsJson( const BOARD* aBoard, const json& aRequest )
{
    MAIN_PATH_OPTIONS o;
    o.mode = aRequest.value( "mode", std::string( "main" ) );
    o.minPads = std::max( 2, aRequest.value( "min_pads", 3 ) );
    o.maxMm = aRequest.value( "max_mm", 0.0 );

    if( aRequest.contains( "nets" ) && aRequest["nets"].is_array() )
    {
        for( const json& n : aRequest["nets"] )
        {
            if( n.is_string() )
                o.nets.push_back( n.get<std::string>() );
        }
    }

    const MAIN_PATH_RESULT r = MainPaths( aBoard, o );
    const int              maxLines = std::max( 1, aRequest.value( "max_lines", 400 ) );

    json links = json::array();

    for( const MAIN_PATH_LINK& L : r.links )
    {
        json j = { { "a", L.a }, { "b", L.b }, { "a_at", { L.ax, L.ay } }, { "b_at", { L.bx, L.by } }, { "count", L.count },
                   { "nets", L.nets }, { "mm", L.mm } };

        if( L.far_ )
            j["far"] = true;

        links.push_back( j );
    }

    json lines = json::array();

    for( const MAIN_PATH_LINE& l : r.lines )
    {
        json j = { { "from", l.fromPad }, { "to", l.toPad }, { "from_at", { l.x1, l.y1 } }, { "to_at", { l.x2, l.y2 } }, { "net", l.net } };

        if( !l.through.empty() )
            j["through"] = l.through;

        lines.push_back( j );

        if( (int) lines.size() >= maxLines )
            break;
    }

    json out = { { "mode", o.mode }, { "devices", r.devices }, { "folded", r.folded }, { "links", links }, { "lines", lines } };

    if( (int) r.lines.size() > maxLines )
        out["lines_cut"] = (int) r.lines.size() - maxLines;

    if( o.mode == "power" )
    {
        json rails = json::array();

        for( const MAIN_PATH_RESULT::RAIL& R : r.rails )
            rails.push_back( { { "net", R.net }, { "devices", R.devices }, { "pads", R.pads } } );

        out["rails"] = rails;
    }

    return out;
}

} // namespace ANALYSIS
